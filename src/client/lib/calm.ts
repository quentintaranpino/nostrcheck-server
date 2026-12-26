/** Piles of accents over a letter (zalgo) run over the lines around it: three are enough for any language. */
const calm = (text: string): string => text.replace(/(\p{M}{3})\p{M}+/gu, '$1');

export { calm };
