/** The browser must receive an explicitly configured public TLS endpoint,
 * never the internal LiveKit API address or a URL containing credentials. */
export function automaticAudioFrontendUrl(value: string | undefined): string | undefined {
    if (!value) return undefined;
    try {
        const url = new URL(value);
        if (url.protocol !== "wss:" || !url.hostname || url.username || url.password || url.search || url.hash)
            return undefined;
        return url.toString();
    } catch {
        return undefined;
    }
}
