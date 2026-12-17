// The icon sprite: one stroke weight, coloured by currentColor. Pages refer to icons as <use href="#i-name">.
// Constant markup only: nothing from the server or the user goes into it.

const ATTRS = "viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'";

const ICONS: Record<string, string> = {
	back: "<path d='M15 18l-6-6 6-6'/>",
	chev: "<path d='M9 6l6 6-6 6'/>",
	check: "<path d='M5 12.5l4.5 4.5L19 7.5'/>",
	cross: "<path d='M6 6l12 12M18 6L6 18'/>",
	think: "<path d='M12 4v4M12 16v4M4 12h4M16 12h4M6.5 6.5l2.5 2.5M15 15l2.5 2.5M17.5 6.5L15 9M9 15l-2.5 2.5'/>",
	send: "<path d='M12 19V5M6 11l6-6 6 6'/>",
	stop: "<rect x='7' y='7' width='10' height='10' rx='2' fill='currentColor' stroke='none'/>",
	plus: "<path d='M12 5v14M5 12h14'/>",
	alert: "<path d='M12 3.5l9 16H3z'/><path d='M12 10v4M12 17h.01'/>",
	ask: "<circle cx='12' cy='12' r='9'/><path d='M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.7M12 17h.01'/>",
	lock: "<rect x='5' y='11' width='14' height='9' rx='2'/><path d='M8 11V8a4 4 0 0 1 8 0v3'/>",
	eye: "<path d='M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z'/><circle cx='12' cy='12' r='2.8'/>",
	laptop: "<rect x='4' y='5' width='16' height='11' rx='1.5'/><path d='M2 19h20'/>",
	expand: "<path d='M8 4H4v4M16 4h4v4M8 20H4v-4M16 20h4v-4'/>",
	collapse: "<path d='M4 8h4V4M20 8h-4V4M4 16h4v4M20 16h-4v4'/>",
	retry: "<path d='M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5'/>",
	search: "<circle cx='11' cy='11' r='6'/><path d='M20 20l-4.5-4.5'/>",
	spinner: "<path d='M12 3a9 9 0 1 0 9 9'/>",
	sun: "<circle cx='12' cy='12' r='4'/><path d='M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4'/>",
	moon: "<path d='M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z'/>",
	phone: "<rect x='7' y='2.5' width='10' height='19' rx='2.2'/><path d='M11 18.5h2'/>",
	folder: "<path d='M3.5 7A1.5 1.5 0 0 1 5 5.5h4l2 2h8A1.5 1.5 0 0 1 20.5 9v8.5A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z'/>",
	file: "<path d='M14 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8z'/><path d='M14 3.5V8h4.5'/>",
	play: "<circle cx='12' cy='12' r='9'/><path d='M10 8.5v7l5.5-3.5z'/>",
	download: "<path d='M12 4v11M7 10l5 5 5-5M5 19.5h14'/>",
	chat: "<path d='M5 5.5h14A1.5 1.5 0 0 1 20.5 7v8a1.5 1.5 0 0 1-1.5 1.5h-8L6.5 20v-3.5H5A1.5 1.5 0 0 1 3.5 15V7A1.5 1.5 0 0 1 5 5.5z'/>",
	gear: "<circle cx='12' cy='12' r='3'/><path d='M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z'/>",
};

const symbols = Object.entries(ICONS)
	.map(([id, body]) => `<symbol id='i-${id}' ${ATTRS}>${body}</symbol>`)
	.join("");
document.body.insertAdjacentHTML("afterbegin", `<svg width='0' height='0' class='sprite' aria-hidden='true' focusable='false'>${symbols}</svg>`);

export {};
