/** Draws a text as a QR code. Hides the box when it can't: the link and the copy button next to it still work. */
const drawQr = async (box: HTMLElement, text: string, margin = 0): Promise<void> => {
	box.hidden = false;
	box.replaceChildren();
	try {
		// CommonJS package: its functions sit on the default export.
		const mod = await import('qrcode');
		const QR = (mod as unknown as { default?: typeof mod }).default || mod;
		box.innerHTML = await QR.toString(text, { type: 'svg', margin, errorCorrectionLevel: 'M' });
	} catch (error) { console.error('QR code failed', error); box.hidden = true; }
};

/** A Lightning invoice. In capitals the code is smaller. */
const drawInvoice = (box: HTMLElement, invoice: string, margin = 0): Promise<void> => drawQr(box, invoice.toUpperCase(), margin);

export { drawInvoice, drawQr };
