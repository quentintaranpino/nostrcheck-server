/** When something ends, for a sentence. "today at 18:20", "tomorrow at 12:02", or with its date when it is later. */
const untilText = (ends: number, now: number = Date.now()): string => {
	const end = new Date(ends), day = new Date(now);
	const time = end.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
	if (end.toDateString() == day.toDateString()) return `today at ${time}`;
	day.setDate(day.getDate() + 1);
	if (end.toDateString() == day.toDateString()) return `tomorrow at ${time}`;
	return `${end.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })} at ${time}`;
};

export { untilText };
