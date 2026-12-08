/** Hands the bytes to the browser's download manager and releases the temporary URL. */
export function saveDownload(file: Blob, name: string): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  link.click();
}
