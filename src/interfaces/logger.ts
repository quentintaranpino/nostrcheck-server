// The same message, however many times it was written.
interface LogGroup {
	id: number;
	severity: string;
	// The last one, as it was written.
	message: string;
	times: number;
	date: Date;
	first: Date;
	// The last ones with their time, newest first.
	latest: string;
}

export { LogGroup };
