/** The smallest thumbnail the server makes (200, 400 or 800 px wide) that still covers a tile this many CSS pixels wide. */
const thumbUrl = (url: string, width: number): string => {
	const needed = width * (window.devicePixelRatio || 1);
	return url + (url.includes('?') ? '&' : '?') + 'w=' + (needed <= 200 ? 200 : needed <= 400 ? 400 : 800);
};

const reducedMotion = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

export { thumbUrl, reducedMotion };
