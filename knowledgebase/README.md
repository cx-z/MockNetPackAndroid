# MockNetPackAndroid Knowledge Base

This directory is reserved for the Android SDK's layered knowledge base. The SDK already includes connection management, OkHttp capture and mocking, binary codecs, and QR pairing.

The planned `overview.md`, `architecture.md`, and `code-map.md` documents are not yet present. See the [SDK README](../README.md) for integration, functional boundaries, and validation commands. The public API is defined in `mocknetpack/src/main/java/com/mocknetpack/android/MockNetPack.kt`.

Additional design documents live in the enclosing platform workspace's `tasks/` directory and are not distributed with this standalone SDK repository.

Request-body stream ownership is implemented in
`internal/capture/TeeRequestBody.kt`: delegate closure drains the tee buffer;
post-write emission happens only while the tee remains open. This supports closing gzip
and plain request bodies without re-emitting on a closed sink. Closure and I/O
errors remain owned by the original body/downstream. Regression coverage lives in
`TeeRequestBodyTest.kt`; capture sampling still preserves wire bytes and length.
