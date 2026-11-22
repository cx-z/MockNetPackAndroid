// Page hooks adapted from the MockNetPackKit 1.2.0 H5 capture and Mock scripts.
(() => {
  "use strict";
  if (globalThis !== globalThis.top || !/^https?:$/.test(location.protocol)) return;
  const bridge = globalThis.__mockNetPackAndroidHTTP;
  if (!bridge || globalThis.__mockNetPackRefreshHTTP) return;

  const sendBridgeMessage = bridge.postMessage.bind(bridge);
  const credential = "__MNP_BRIDGE_CREDENTIAL__";
  const chunkSize = 32 * 1024;
  const pendingMessages = new Map();
  let rpcID = 0;
  const sampleQueue = [];
  const dropReasons = new Set();
  let sampleBytes = 0;
  let drainingSamples = false;
  let capacityRevision = 0;
  let capacityWaiter;

  // 每个原因只记录一次；失败只丢弃当前样本，不增加网络或握手重试。
  function logSampleDrop(reason) {
    if (dropReasons.has(reason)) return;
    dropReasons.add(reason);
    globalThis.console?.debug?.("[MockNetPack H5] sample discarded: " + reason);
  }

  // 页面队列最多 64 条、8 MiB 字符存储；Native 满额时仍由页面持有正文。
  function queueSample(current, kind, fields, deadline = Date.now() + 10000) {
    const bytes = 2 * (fields.payload.length + (fields.summary?.length || 0));
    if (sampleQueue.length >= 64 || sampleBytes + bytes > 8 * 1024 * 1024) {
      logSampleDrop("page queue budget");
      return Promise.reject(new Error("MockNetPack sample queue full"));
    }
    return new Promise((resolve, reject) => {
      const entry = { current, kind, fields, deadline, bytes, resolve, reject };
      sampleQueue.push(entry);
      sampleBytes += bytes;
      entry.timer = setTimeout(() => finishSample(entry, new Error("sample expired")), Math.max(0, deadline - Date.now()));
      drainSamples();
    });
  }

  // 应答、过期和生命周期清理共用一次性出口，及时释放队列正文。
  function finishSample(entry, error) {
    const index = sampleQueue.indexOf(entry);
    if (index < 0) return;
    sampleQueue.splice(index, 1);
    sampleBytes -= entry.bytes;
    clearTimeout(entry.timer);
    if (error) {
      for (const [rpc, pending] of pendingMessages) {
        if (pending.owner !== entry) continue;
        pendingMessages.delete(rpc);
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      logSampleDrop(error.message);
      entry.reject(error);
    }
    else entry.resolve();
  }

  // 停采或切页使旧队列及在途样本 RPC 失效；不影响业务请求和 Mock 决策 RPC。
  function clearSampleQueue() {
    for (const entry of [...sampleQueue]) finishSample(entry, new Error("page or session changed"));
    for (const [rpc, pending] of pendingMessages) {
      if (pending.kind !== "record" && pending.kind !== "mockHit") continue;
      pendingMessages.delete(rpc);
      clearTimeout(pending.timer);
      pending.reject(new Error("page or session changed"));
    }
    capacityWaiter?.resolve();
  }

  // 只等待空位版本前进，不轮询、不扩大 Native 接纳上限。
  function waitForCapacity(version, entry) {
    if (capacityRevision > version || !sampleQueue.includes(entry)) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        if (capacityWaiter?.resolve === finish) capacityWaiter = undefined;
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, entry.deadline - Date.now()));
      capacityWaiter = { version, resolve: finish };
    });
  }

  // 一页同刻只有一个样本在 Native 处理。busy 不消费样本 ID，空位通知后再申请接纳。
  async function drainSamples() {
    if (drainingSamples) return;
    drainingSamples = true;
    try {
      while (sampleQueue.length) {
        const entry = sampleQueue[0];
        if ((entry.current !== state && entry.current !== departingState) || Date.now() >= entry.deadline) {
          finishSample(entry, new Error("stale or expired sample"));
          continue;
        }
        try {
          const result = await postBridge(entry.kind, entry.fields, entry);
          if (!sampleQueue.includes(entry)) continue;
          if (result?.busy) { await waitForCapacity(result.capacity, entry); continue; }
          finishSample(entry, result?.accepted ? undefined : new Error("native rejected sample"));
        } catch (_) {
          finishSample(entry, new Error("sample RPC failed"));
        }
      }
    } finally { drainingSamples = false; }
  }

  // Split large bridge transfers below WebView's IPC buffer size. Only the
  // matching live RPC can assemble a reply, and incomplete replies expire.
  function postBridge(kind, fields, owner) {
    if (pendingMessages.size >= 64) return Promise.reject(new Error("MockNetPack bridge busy"));
    const rpc = ++rpcID;
    const identity = { document: documentID, credential, rpc };
    const envelope = { ...fields, ...identity, kind };
    const payload = envelope.payload;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingMessages.delete(rpc);
        reject(new Error("MockNetPack bridge timeout"));
      }, kind === "mock" ? 250 : kind === "hello" && startup
        ? Math.max(1, startup.deadline - Date.now()) : kind === "record" || kind === "mockHit" ? 10000 : 1500);
      pendingMessages.set(rpc, { kind, owner, resolve, reject, timer, parts: [], chars: 0 });
      try {
        if (typeof payload !== "string" || payload.length <= chunkSize) {
          sendBridgeMessage(JSON.stringify(envelope));
        } else {
          delete envelope.payload;
          const total = Math.ceil(payload.length / chunkSize);
          for (let part = 0; part < total; part++) {
            sendBridgeMessage(JSON.stringify({ ...envelope, part, total,
              chunk: payload.slice(part * chunkSize, (part + 1) * chunkSize) }));
          }
        }
      } catch (error) {
        clearTimeout(timer);
        pendingMessages.delete(rpc);
        reject(error);
      }
    });
  }

  bridge.onmessage = event => {
    try {
      const reply = JSON.parse(event.data);
      if (reply.document !== documentID) return;
      if (Number.isSafeInteger(reply.capacity)) {
        capacityRevision = Math.max(capacityRevision, reply.capacity);
        if (capacityWaiter && capacityRevision > capacityWaiter.version) capacityWaiter.resolve();
        return;
      }
      if (reply.disable) {
        revision++;
        departingState = undefined;
        discardStartup();
        clearState();
        return;
      }
      if (reply.refresh) { refresh(); return; }
      const pending = pendingMessages.get(reply.rpc);
      if (!pending) return;
      let value = reply.value;
      if (typeof reply.chunk === "string") {
        if (reply.part !== pending.parts.length || reply.total < 2 || reply.total > 192) return;
        pending.chars += reply.chunk.length;
        if (pending.chars > 5 * 1024 * 1024) return;
        pending.parts.push(reply.chunk);
        if (pending.parts.length !== reply.total) return;
        value = JSON.parse(pending.parts.join(""));
      }
      pendingMessages.delete(reply.rpc);
      clearTimeout(pending.timer);
      pending.resolve(value);
    } catch (_) {}
  };
