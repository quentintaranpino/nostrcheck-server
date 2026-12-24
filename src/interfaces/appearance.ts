interface UserdashcardPrefs {
    id: string;
    visible: boolean;
    order: number;
}
  
    
interface userPrefs {
    id: string;
    dashcards?: UserdashcardPrefs[];
}
  
const acceptedSettigsFiles = [
    "appearance.server.logo.light",
    "appearance.server.logo.dark",
    "relay.icon",
];

type SettingsFileOptions = {
	width: number;
	height: number;
	background: { r: number; g: number; b: number; alpha: number };
	format: "png" | "webp";
	quality?: number;
};

const settingsFileConfig: Record<string, SettingsFileOptions> = {
	"relay.icon": {
		width: 200,
		height: 200,
		background: { r: 0, g: 0, b: 0, alpha: 0 },
		format: "png",
		quality: 95
	},
	"default": {
		width: 180,
		height: 61,
		background: { r: 0, g: 0, b: 0, alpha: 0 },
		format: "png",
		quality: 95
	}
};

export { userPrefs, acceptedSettigsFiles, settingsFileConfig };