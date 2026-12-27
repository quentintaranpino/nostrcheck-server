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
    "appearance.site.icon",
    "appearance.home.cover",
    "relay.icon",
];

type SettingsFileOptions = {
	// The most it is kept at.
	width: number;
	height: number;
	format: "png" | "webp";
	quality: number;
	// Kept as it is when it is only a drawing (lib/frontend/svg.ts).
	svg: boolean;
	// Always this size, filled up with a clear edge.
	pad: boolean;
};

const settingsFileConfig: Record<string, SettingsFileOptions> = {
	"relay.icon": { width: 200, height: 200, format: "png", quality: 95, svg: false, pad: true },
	"appearance.site.icon": { width: 512, height: 512, format: "png", quality: 95, svg: true, pad: true },
	"appearance.home.cover": { width: 2400, height: 1600, format: "webp", quality: 82, svg: false, pad: false },
	// Logos, shown 40px high: sharp on any screen.
	"default": { width: 720, height: 244, format: "png", quality: 95, svg: true, pad: false },
};

// What one site icon is turned into. Same names as the ones the server comes with.
const siteIconFiles = [
	"favicon.svg",
	"favicon.ico",
	"favicon-16x16.png",
	"favicon-32x32.png",
	"apple-touch-icon.png",
	"android-chrome-192x192.png",
	"android-chrome-512x512.png",
	"maskable-512x512.png",
];

export { userPrefs, acceptedSettigsFiles, settingsFileConfig, siteIconFiles };
