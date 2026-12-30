// What a setting is. Every section of /settings is a list of these, and the page,
// the changes bar, the search and the checks of updateSettings are built from it.
// Free of project imports, like the rest of this folder: the client and the tests
// load it too.

type SettingType =
	"text" | "textarea" | "markdown" | "number" | "password" | "list"	// a list is added to and removed from, one by one
	| "checkbox"
	| "order"	// the options that are on, in the order they go
	| "select" | "choice"	// choice: a few options in sight, as buttons or as cards
	| "color"
	| "file"
	| "fixed";		// shown, not editable: it is set in config/local.json

interface SettingOption {
	value: string;
	label: string;
	help?: string;
	// cards: name of the drawing, styled as .nc-choice-art[data-art="<name>"]
	art?: string;
	// order: id of the group with its settings (SettingGroup.dialog), opened from its row.
	edit?: string;
}

// The setting is there only while another one has (or hasn't) one of these values.
// The condition of that other one counts too, so chains don't repeat it.
interface When {
	key: string;
	is?: string | boolean | number | (string | boolean | number)[];
	not?: string | boolean | number | (string | boolean | number)[];
}

interface SettingNote {
	tone: "danger" | "warning" | "info";
	// {files}: how many files there are and what they take.
	text: string;
	// Only while its field has a change without saving. "on": and that change turns it on.
	edited?: boolean | "on";
	when?: When;
}

// Asked before it is saved with this value.
interface SettingAsk {
	value: string;
	title: string;
	text: string;
	// What the button that goes on says.
	go: string;
}

// What a value is, to say it in words under the control (words.ts).
type Reads = "seconds" | "ms" | "days" | "megapixels" | "snippets";

interface Setting {
	// Dotted path in the config.
	key: string;
	type: SettingType;
	label: string;
	// One short sentence, or nothing when the label says it.
	help?: string;
	// Words of the help that lead to another setting, by its key.
	helpLink?: { words: string; section: string; key: string };
	// What few people need: behind "More".
	more?: string;
	note?: SettingNote;
	ask?: SettingAsk;
	placeholder?: string;
	// Can't be empty. A number never can, unless this is false.
	required?: boolean;
	// The same for every domain: read-only while one is being edited.
	global?: boolean;
	// number: 0 is the smallest if not said. list: max is how many it takes.
	min?: number;
	max?: number;
	// number: how many of what the config holds make one of what the page shows. min and max are of the config.
	scale?: number;
	reads?: Reads;
	// Regular expression for the whole value, or for each one of a list, and what it asks for in words.
	pattern?: string;
	rule?: string;
	options?: SettingOption[];
	cards?: boolean;
	// color: a few to start from.
	swatches?: string[];
	rows?: number;
	// markdown: the setting that says how it goes, for the preview.
	layout?: string;
	// file: the picture in use, its size, and whether it goes on a dark ground.
	preview?: { src: string; width: number; height: number; dark?: boolean };
	// file: what it says while nothing is uploaded, when the default isn't enough.
	nothing?: string;
	// file: what can be chosen. PNG, JPG and WebP if not said.
	accept?: string;
	when?: When;
	// Slug of the section with the rest of its settings, linked from here.
	page?: string;
	// What it is while the config holds nothing for it: the default of a plugin's setting.
	fallback?: unknown;
}

interface SettingGroup {
	label?: string;
	// Part of the group before it: a smaller title.
	inner?: boolean;
	// Its fields go in a dialog, opened from the option of an "order" that names its id.
	dialog?: boolean;
	id?: string;
	help?: string;
	when?: When;
	fields: Setting[];
	// What a list of fields can't say: components/admin/settings/<partial>.ejs, after the fields.
	partial?: string;
	// A plugin: printed as a tile with a dialog (components/admin/settings/plugin.ejs) instead of as a list.
	about?: { name: string; title: string; text: string[]; usable: boolean; own: boolean; facts: string[]; notes: SettingNote[]; tries: string[]; find: string };
}

interface SettingSection {
	help?: string;
	note?: SettingNote;
	// Links to the groups at the top, for a long section.
	jump?: boolean;
	groups: SettingGroup[];
}

// A section can depend on the config: the modules and the pages it has.
type SectionDefinition = SettingSection | ((config: any) => SettingSection);

export type { SettingType, Reads, SettingOption, When, SettingNote, SettingAsk, Setting, SettingGroup, SettingSection, SectionDefinition };
