/** The smallest thumbnail the server makes (200, 400 or 800 px wide) that still covers a tile this many CSS pixels wide. */
const thumbUrl = (url: string, width: number): string => {
	const needed = width * (window.devicePixelRatio || 1);
	return url + (url.includes('?') ? '&' : '?') + 'w=' + (needed <= 200 ? 200 : needed <= 400 ? 400 : 800);
};

/** The same for the thumbnails that keep the shape of the file (320 or 640 px high), for a tile this high. */
const shapeUrl = (url: string, height: number): string => {
	return url + (url.includes('?') ? '&' : '?') + 'h=' + (height * (window.devicePixelRatio || 1) <= 360 ? 320 : 640);
};

const reducedMotion = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

export { thumbUrl, shapeUrl, reducedMotion };
