/**
 * Every Mantine component the web UI uses has to have its stylesheet imported in
 * `web/src/main.tsx`, because the UI imports them one by one rather than the whole of
 * `@mantine/core/styles.css`.
 *
 * It is a check rather than a convention because the failure is invisible to everything else: a
 * missing stylesheet type-checks, builds, and renders an unstyled control that looks like a
 * defect in the page. Four were missing when the Knowledge page landed — Spoiler, Combobox (which
 * `Select` needs), Breadcrumbs and NumberInput — and each was found by eye, one at a time.
 *
 * Why not import the whole stylesheet and delete the list: the per-component imports are what keep
 * the bundle to the components the UI actually uses, and the list is also a readable record of
 * which those are. The cost of keeping it honest is this file.
 */
import { describe, expect, test } from "bun:test";
import { parse } from "@babel/parser";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const web = join(root, "web/src");
/**
 * The stylesheets `@mantine/core` actually ships: a component with no file here has no styles of
 * its own, so asking for one would ask for a file that cannot exist. The package is installed
 * under `web/`, which is where the UI's own dependencies live.
 */
const sheets = new Set(
	readdirSync(join(root, "web/node_modules/@mantine/core/styles"))
		.filter(name => name.endsWith(".css") && !name.endsWith(".layer.css"))
		.map(name => name.slice(0, -4)),
);

/** Every `.tsx`/`.ts` file under `web/src`. */
function sources(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...sources(path));
		else if (entry.name.endsWith(".tsx") || entry.name.endsWith(".ts")) found.push(path);
	}
	return found;
}

/** Import declarations only: examples in comments and strings cannot load styles or components. */
function* imports(file: string) {
	const source = parse(readFileSync(file, "utf8"), {
		sourceType: "module",
		attachComment: false,
		plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
	});
	for (const statement of source.program.body) {
		if (statement.type === "ImportDeclaration" && statement.importKind !== "type") yield statement;
	}
}

/**
 * Components that bring another one's styles with them, and components with no stylesheet of
 * their own. A name here is one the check does not ask for; each says why it is not asked for.
 */
const COVERED: Record<string, string> = {
	// Layout and context with no CSS of their own. A name whose sheet the package does not ship
	// never reaches this table: the check only asks for sheets that exist.
	MantineProvider: "context, no styles",
	Box: "a styled div, covered by baseline",
	Portal: "renders elsewhere, no styles",
	Transition: "animation only",
	Collapse: "animation only",
	VisuallyHidden: "VisuallyHidden.css",
	// Compound components whose styles come under the parent's name.
	"Tabs.List": "Tabs.css",
	"Tabs.Tab": "Tabs.css",
	"Tabs.Panel": "Tabs.css",
	"Radio.Group": "Radio.css",
	"Checkbox.Group": "Checkbox.css",
	"Combobox.Target": "Combobox.css",
	"Menu.Target": "Menu.css",
	"Menu.Dropdown": "Menu.css",
	"Menu.Item": "Menu.css",
	"Menu.Label": "Menu.css",
	"Menu.Divider": "Menu.css",
	"AppShell.Navbar": "AppShell.css",
	"AppShell.Main": "AppShell.css",
	"AppShell.Header": "AppShell.css",
	"AppShell.Section": "AppShell.css",
	"Timeline.Item": "Timeline.css",
	"Accordion.Item": "Accordion.css",
	"Accordion.Control": "Accordion.css",
	"Accordion.Panel": "Accordion.css",
	"Spoiler.Control": "Spoiler.css",
	"Table.Thead": "Table.css",
	"Table.Tbody": "Table.css",
	"Table.Tr": "Table.css",
	"Table.Th": "Table.css",
	"Table.Td": "Table.css",
	"Fieldset.Legend": "Fieldset.css",
};

/** Components whose stylesheet another one's covers: `Select` renders a `Combobox`, and so on. */
const NEEDS: Record<string, readonly string[]> = {
	Select: ["Combobox", "Input"],
	MultiSelect: ["Combobox", "Input", "Pill", "PillsInput"],
	TagsInput: ["Combobox", "Input", "Pill", "PillsInput"],
	Autocomplete: ["Combobox", "Input"],
	TextInput: ["Input"],
	Textarea: ["Input"],
	NumberInput: ["Input"],
	PasswordInput: ["Input"],
	SegmentedControl: ["SegmentedControl"],
	Drawer: ["ModalBase", "Overlay", "CloseButton"],
	Modal: ["ModalBase", "Overlay", "CloseButton"],
	Tooltip: ["Tooltip"],
	Menu: ["Menu", "Popover"],
	Popover: ["Popover"],
};

describe("every Mantine component the web UI uses has its stylesheet", () => {
	const imported = new Set<string>();
	let whole = false;
	for (const declaration of imports(join(web, "main.tsx"))) {
		const path = declaration.source.value;
		if (path === "@mantine/core/styles.css") whole = true;
		const sheet = /^@mantine\/core\/styles\/([A-Za-z]+)\.css$/.exec(path)?.[1];
		if (sheet) imported.add(sheet);
	}

	test("every name in the tables is one Mantine ships a stylesheet for", () => {
		// The tables say which sheet covers which component, and they are written by hand: a name
		// that ships no file is a mistake in the table, and the only thing that would catch it.
		const wrong: string[] = [];
		for (const [name, sheet] of Object.entries(COVERED)) if (sheet.endsWith(".css") && !sheets.has(sheet.slice(0, -4))) wrong.push(`COVERED[${name}] → ${sheet}`);
		for (const [name, wanted] of Object.entries(NEEDS)) for (const sheet of wanted) if (!sheets.has(sheet)) wrong.push(`NEEDS[${name}] → ${sheet}.css`);
		expect(wrong.sort()).toEqual([]);
	});

	test("the list in main.tsx covers what is imported from @mantine/core", () => {
		if (whole) return; // The whole stylesheet is imported: there is no list to keep honest.
		const used = new Map<string, string>();
		for (const file of sources(web)) {
			for (const declaration of imports(file)) {
				if (declaration.source.value !== "@mantine/core") continue;
				for (const binding of declaration.specifiers) {
					if (binding.type !== "ImportSpecifier" || binding.importKind === "type") continue;
					// Styles follow the imported component, not its local alias.
					const name = binding.imported.type === "Identifier" ? binding.imported.name : binding.imported.value;
					if (/^[A-Z]/.test(name)) used.set(name, file.slice(root.length + 1));
				}
			}
		}
		const missing: string[] = [];
		for (const [name, where] of used) {
			if (name in COVERED) continue;
			// A component Mantine ships no sheet for (`Select`, `TextInput`, `CopyButton` …) is styled
			// by another one's, which `NEEDS` names; asking for its own file would ask for nothing.
			const wanted = [...(sheets.has(name) ? [name] : []), ...(NEEDS[name] ?? [])];
			for (const sheet of wanted) {
				if (!imported.has(sheet)) missing.push(`${sheet}.css (for <${name}> in ${where})`);
			}
		}
		expect(missing.sort()).toEqual([]);
	});
});
