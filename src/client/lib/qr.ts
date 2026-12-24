/** Draws a Lightning invoice as a QR code. Hides the box when it can't: the wallet link and the copy button still work. */
const drawInvoice = async (box: HTMLElement, invoice: string, margin = 0): Promise<void> => {
	box.hidden = false;
	box.replaceChildren();
	try {
		// CommonJS package: its functions sit on the default export.
		const mod = await import('qrcode');
		const QR = (mod as unknown as { default?: typeof mod }).default || mod;
		box.innerHTML = await QR.toString(invoice.toUpperCase(), { type: 'svg', margin, errorCorrectionLevel: 'M' });
	} catch (error) { console.error('QR code failed', error); box.hidden = true; }
};

export { drawInvoice };
