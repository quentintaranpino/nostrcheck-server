import { useEffect, useState } from 'preact/hooks';

// A video gets its first frame at once unless the server has to repackage it first.
const PATIENCE = 1500;

/**
 * Whether a video is taking long enough to say so.
 * @param loading - From its source being set until it shows something.
 */
const usePreparing = (loading: boolean): boolean => {
	const [late, setLate] = useState(false);
	useEffect(() => {
		setLate(false);
		if (!loading) return;
		const timer = setTimeout(() => setLate(true), PATIENCE);
		return () => clearTimeout(timer);
	}, [loading]);
	return loading && late;
};

export { usePreparing };
