export function icon(name: "sidebar" | "plus" | "search" | "history" | "hosts" | "watches" | "settings" | "filter" | "copy" | "check" | "bell" | "account" | "sign-out" | "arrow-down"): string {
	const paths = {
		sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
		plus: '<path d="M12 5v14M5 12h14"/>',
		"arrow-down": '<path d="M12 4v16m-7-7 7 7 7-7"/>',
		search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
		history: '<path d="M3 11a9 9 0 1 1 2.5 7M3 4v7h7M12 7v5l3 2"/>',
		hosts: '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.01M7 17.5h.01"/>',
		// The ◷ this row used to be, drawn at the set's size and stroke. No arrow,
		// so it does not read as History's clock two rows up.
		watches: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5h4.5"/>',
		settings: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
		// Upright sliders, where Settings' are laid flat: the two sit in the same
		// column and must not read as the same control at 14px.
		filter: '<path d="M8 4v5M8 15v5M16 4v7M16 17v3"/><circle cx="8" cy="12" r="2.6"/><circle cx="16" cy="14" r="2.6"/>',
		copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4H4v12h4"/>',
		check: '<path d="m5 12 4 4L19 6"/>',
		bell: '<path d="M6 10a6 6 0 0 1 12 0v4l2 3H4l2-3Z"/><path d="M10 19.5a2 2 0 0 0 4 0"/>',
		account: '<circle cx="12" cy="7.5" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
		"sign-out": '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9"/>',
	};
	return `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
}
