/**
 * OPS-485: the trusted source of the employee role (docs/agent/intern-boundary.md).
 *
 * The production OIDC bridge issues no `tags` claim, so the role is derived here, server-side, from the
 * verified email of the login (`authenticatedEmail`: set only for a verified `user:` subject) and the
 * secret `RAYVEN_EMPLOYEE_EMAILS`. The reserved tag is stripped from every other source (token, admin API),
 * so neither a client nor a stale token can claim it. Unknown means "not an employee".
 */
export const EMPLOYEE_ROLE_TAG = "rayven-employee";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Comma, semicolon or whitespace separated; compared lowercased. Malformed entries are ignored. */
export function parseEmployeeEmails(raw: string | undefined): ReadonlySet<string> {
    const emails = new Set<string>();
    for (const entry of (raw ?? "").split(/[\s,;]+/)) {
        const email = entry.trim().toLowerCase();
        if (EMAIL.test(email)) emails.add(email);
    }
    return emails;
}

export function withTrustedRoleTags(
    tags: readonly string[],
    authenticatedEmail: string | undefined,
    employeeEmails: ReadonlySet<string>,
): string[] {
    const result = tags.filter((tag) => tag !== EMPLOYEE_ROLE_TAG);
    if (authenticatedEmail && employeeEmails.has(authenticatedEmail.trim().toLowerCase())) {
        result.push(EMPLOYEE_ROLE_TAG);
    }
    return result;
}

let cached: { raw: string | undefined; emails: ReadonlySet<string> } | undefined;

/** Never logs the list or an address; only whether a source is configured. */
export function employeeEmailsFromEnv(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
    const raw = env.RAYVEN_EMPLOYEE_EMAILS;
    if (cached && cached.raw === raw) return cached.emails;
    const emails = parseEmployeeEmails(raw);
    if (emails.size === 0) console.info("employee_role_source_empty");
    cached = { raw, emails };
    return emails;
}
