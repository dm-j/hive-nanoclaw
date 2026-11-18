/** The router's size measure (PrefixRouter lib/breakdown.js): units = ceil(bytes / 4). Used to plan a request before sending it. */
export const units = (text: string): number => Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
