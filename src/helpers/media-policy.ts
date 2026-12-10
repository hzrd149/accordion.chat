/** v0.1 allowed unbounded uploads. Retain bounded playback for older large files;
 * new uploads are capped by Concord at `Media.MAX_UPLOAD_BYTES`. */
export const MAX_ATTACHMENT_DOWNLOAD_BYTES = 128 * 1024 * 1024;
