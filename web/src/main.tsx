import { MantineProvider } from "@mantine/core";
// Per component rather than the whole of `@mantine/core/styles.css`: the shell uses a dozen of
// Mantine's components, and the rest of its stylesheet would be carried for nothing. A converted
// page adds what it uses here.
//
// The three base files first, in the order Mantine's per-component page gives them:
// `default-css-variables.css` is what defines every `--mantine-*` colour, size, radius and shadow
// the component files read, and without it they compute to nothing and the shell renders bare.
import "@mantine/core/styles/baseline.css";
import "@mantine/core/styles/default-css-variables.css";
import "@mantine/core/styles/global.css";
// Then the components a dependency comes before what depends on it: NavLink and the palette's
// actions are rendered as UnstyledButton, whose `padding: 0` would otherwise win over theirs.
import "@mantine/core/styles/ScrollArea.css";
import "@mantine/core/styles/UnstyledButton.css";
import "@mantine/core/styles/VisuallyHidden.css";
import "@mantine/core/styles/Paper.css";
import "@mantine/core/styles/CloseButton.css";
import "@mantine/core/styles/Group.css";
import "@mantine/core/styles/Overlay.css";
import "@mantine/core/styles/ModalBase.css";
import "@mantine/core/styles/Input.css";
import "@mantine/core/styles/ActionIcon.css";
import "@mantine/core/styles/AppShell.css";
import "@mantine/core/styles/Badge.css";
import "@mantine/core/styles/Burger.css";
import "@mantine/core/styles/Divider.css";
import "@mantine/core/styles/Kbd.css";
import "@mantine/core/styles/Modal.css";
import "@mantine/core/styles/NavLink.css";
import "@mantine/core/styles/Text.css";
import "@mantine/core/styles/Tooltip.css";
// What the People page is built from, on top of the shell's own.
import "@mantine/core/styles/Accordion.css";
import "@mantine/core/styles/Alert.css";
import "@mantine/core/styles/Anchor.css";
import "@mantine/core/styles/Avatar.css";
import "@mantine/core/styles/Button.css";
import "@mantine/core/styles/Card.css";
// Checkbox lays its box and its label out with the shared inline-input rules.
import "@mantine/core/styles/InlineInput.css";
import "@mantine/core/styles/Checkbox.css";
import "@mantine/core/styles/Chip.css";
import "@mantine/core/styles/Code.css";
import "@mantine/core/styles/Drawer.css";
import "@mantine/core/styles/Indicator.css";
import "@mantine/core/styles/Loader.css";
import "@mantine/core/styles/Menu.css";
import "@mantine/core/styles/Popover.css";
import "@mantine/core/styles/Radio.css";
import "@mantine/core/styles/SegmentedControl.css";
import "@mantine/core/styles/Tabs.css";
import "@mantine/core/styles/Breadcrumbs.css";
import "@mantine/core/styles/Combobox.css";
import "@mantine/core/styles/NumberInput.css";
import "@mantine/core/styles/Spoiler.css";
import "@mantine/core/styles/ThemeIcon.css";
import "@mantine/core/styles/Timeline.css";
import "@mantine/core/styles/Title.css";
import "@mantine/core/styles/Flex.css";
import "@mantine/core/styles/SimpleGrid.css";
import "@mantine/core/styles/Stack.css";
import "@mantine/core/styles/Title.css";
// Settings: the number of times an invite can be used, and the policy editor's grouped fields and
// its selects (a Select is a Combobox, whose dropdown has no look of its own without this).
import "@mantine/core/styles/NumberInput.css";
import "@mantine/core/styles/Fieldset.css";
import "@mantine/core/styles/Combobox.css";
import "@mantine/core/styles/Pill.css";
import "@mantine/core/styles/PillsInput.css";
import "@mantine/spotlight/styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { Boundary } from "./boundary.tsx";
import { Connection } from "./connection.ts";
import { followDaemon } from "./data.ts";
import { KnowdContext } from "./knowd.tsx";
import { LiveFeed } from "./live.ts";
import { theme } from "./theme.ts";
// After Mantine's, so that what is still hand-written wins where the two meet.
import "./styles.css";

const connection = new Connection();
const live = new LiveFeed();
const queryClient = new QueryClient({
	defaultOptions: {
		queries: {
			// A failed request is either the daemon's considered answer or a lost connection, and the
			// reconnect refetches. `always`: the daemon is local, whatever the browser thinks of the network.
			retry: false,
			networkMode: "always",
			staleTime: 5_000,
		},
		mutations: { networkMode: "always" },
	},
});
followDaemon(connection, live, queryClient);
const knowd = { connection, live };

/** In place of the whole page when a render failed outside the boundaries around the texts. */
function Lost() {
	return (
		<div className="scroll">
			<p className="problem">This page could not be shown. Reloading may bring it back; what failed is in the browser's console.</p>
			<button type="button" onClick={() => window.location.reload()}>
				Reload
			</button>
		</div>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");
createRoot(root).render(
	<StrictMode>
		{/* Without this a render that throws anywhere leaves an empty window, and a reload finds the same text again. */}
		<Boundary fallback={<Lost />}>
		{/* The scheme is set in index.html, before the bundle runs, so switching it does not flash. */}
		<MantineProvider theme={theme} defaultColorScheme="auto">
			<QueryClientProvider client={queryClient}>
				<KnowdContext value={knowd}>
					<App />
				</KnowdContext>
			</QueryClientProvider>
		</MantineProvider>
		</Boundary>
	</StrictMode>,
);
