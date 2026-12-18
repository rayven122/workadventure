import type { Page } from "@playwright/test";

export async function dismissNoMicrophoneSoundInfoToast(page: Page): Promise<void> {
    // Required because the "No sound" popup can clutter the view and prevent us clicking the "All settings" close button.
    const ignoreButton = page.getByTestId("no-microphone-sound-ignore");
    await page.addLocatorHandler(ignoreButton, async () => {
        try {
            // The notification may disappear while the page is closing or handling the click.
            // eslint-disable-next-line playwright/no-force-option
            await ignoreButton.click({ force: true });
        } catch (error) {
            if (page.isClosed() || (await ignoreButton.isHidden().catch(() => true))) {
                return;
            }
            throw error;
        }
    });
}
