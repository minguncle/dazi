// Python child processes can take several seconds to start on Windows and busy CI workers.
export const PYTHON_CHILD_TIMEOUT_MS = 30_000
// The panel case also allocates and uploads a 50 MB payload.
export const PYTHON_UPLOAD_TIMEOUT_MS = 60_000
