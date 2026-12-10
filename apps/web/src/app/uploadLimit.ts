/** One upload (all files of the form together) the server accepts; next.config allows 25 MB. */
export const MAX_UPLOAD_BYTES = 24 * 1024 * 1024;

const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** What to tell the person when the chosen files are too much for one upload, else null. */
export function uploadTooBig(sizes: number[], max = MAX_UPLOAD_BYTES): string | null {
  const total = sizes.reduce((n, s) => n + s, 0);
  if (total <= max) return null;
  const limit = `${Math.round(max / (1024 * 1024))} MB`;
  return sizes.length > 1
    ? `These ${sizes.length} files are ${mb(total)} together and one upload takes up to ${limit}. Upload them in smaller groups.`
    : `This file is ${mb(total)} and one upload takes up to ${limit}. Email it to the funding inbox instead.`;
}
