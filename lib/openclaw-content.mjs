/**
 * @typedef {{type:'text',text:string}|{type:'image',data:string,mimeType:string}} OpenClawContent
 * @param {unknown} blocks
 * @returns {OpenClawContent[]}
 */
export function normalizeOpenClawContent(blocks) {
  if (!Array.isArray(blocks)) throw new TypeError('Invalid browser content');
  return blocks.map(block => {
    if (block?.type === 'text' && typeof block.text === 'string') {
      return { type: 'text', text: block.text };
    }
    if (block?.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      return { type: 'image', data: block.data, mimeType: block.mimeType };
    }
    throw new TypeError('Unsupported browser content block');
  });
}
