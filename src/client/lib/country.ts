const regions = new Intl.DisplayNames(['en'], { type: 'region' });

/** The name of a country by its two-letter code. T1 is Tor and XX the ones that aren't known. */
const countryName = (code: string): string => {
	if (code == 'T1') return 'Tor';
	if (code == 'XX' || code == '') return 'Unknown';
	try { return regions.of(code) || code; } catch { return code; }
};

export { countryName };
