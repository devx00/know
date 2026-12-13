/**
 * Mantine's default theme with one primary colour and a roomier spacing and radius scale, as the
 * prototype the owner chose has it: comfortable density without hand-written CSS.
 */
import { createTheme, type MantineThemeOverride } from "@mantine/core";

export const theme: MantineThemeOverride = createTheme({
	primaryColor: "indigo",
	primaryShade: { light: 6, dark: 4 },
	defaultRadius: "md",
	fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
	headings: { fontWeight: "650" },
	spacing: { xs: "0.625rem", sm: "0.875rem", md: "1.125rem", lg: "1.5rem", xl: "2.25rem" },
	components: {
		Card: { defaultProps: { padding: "lg", withBorder: true } },
		Badge: { defaultProps: { variant: "light" } },
		Paper: { defaultProps: { radius: "md" } },
		Tabs: { defaultProps: { keepMounted: false } },
	},
});
