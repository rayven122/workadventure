/**
 * OPS-316: the pusher prefixes every space name with "<world>." before it reaches the back,
 * while a proximity group (bubble) knows its space name without that prefix. Resolve the
 * group's own name only when the prefix matches the joining user's world.
 */
export function proximityGroupSpaceName(spaceName: string, world: string): string | undefined {
    if (!world) return undefined;
    const prefix = `${world}.`;
    if (!spaceName.startsWith(prefix)) return undefined;
    const local = spaceName.slice(prefix.length);
    return local ? local : undefined;
}
