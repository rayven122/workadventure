/**
 * OPS-485: the trusted source of the employee role (docs/agent/intern-boundary.md).
 *
 * The production OIDC bridge issues no `tags` claim, so the role is derived here, server-side, from the
 * verified email of the login (`authenticatedEmail`: set only for a verified `user:` subject) and the
 * secret `RAYVEN_EMPLOYEE_EMAILS`. The reserved tag is stripped from every other source (token, admin API),
 * so neither a client nor a stale token can claim it. Unknown means "not an employee".
 *
 * The resident AI colleague logs in with a Cloudflare Access service token: the bridge gives it the subject
 * `service:<client id>` and no verified email. `RAYVEN_EMPLOYEE_SERVICE_SUBJECTS` lists the service subjects
 * that may stand in the employee building, matched exactly. It grants the same single tag and nothing else.
 */
export const EMPLOYEE_ROLE_TAG = "rayven-employee";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** The bridge's service subject: `service:` + a Cloudflare Access client id (which ends with `.access`). */
const SERVICE_SUBJECT = /^service:[A-Za-z0-9-]{1,128}\.access$/;
/** The recording probe's two test-only principals never get the role (OPS-434). */
const TEST_ONLY_CLIENT_KEYS = ["RECORDING_PROBE_CF_ACCESS_CLIENT_ID", "RECORDING_WITNESS_CF_ACCESS_CLIENT_ID"];

export type EmployeeRoleSource = {
    emails: ReadonlySet<string>;
    serviceSubjects: ReadonlySet<string>;
};

export type LoginIdentity = {
    authenticatedEmail?: string;
    authenticatedSubject?: string;
};

function entries(raw: string | undefined): string[] {
    return (raw ?? "")
        .split(/[\s,;]+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "");
}

/** Comma, semicolon or whitespace separated; compared lowercased. Malformed entries are ignored. */
export function parseEmployeeEmails(raw: string | undefined): ReadonlySet<string> {
    return new Set(
        entries(raw)
            .map((entry) => entry.toLowerCase())
            .filter((email) => EMAIL.test(email)),
    );
}

/**
 * Exact service subjects, case-sensitive. Anything that is not a service subject, and the recording probe's
 * test-only principals, are rejected and only counted.
 */
export function parseEmployeeServiceSubjects(
    raw: string | undefined,
    env: NodeJS.ProcessEnv = {},
): { subjects: ReadonlySet<string>; rejected: number } {
    const testOnly = new Set(
        TEST_ONLY_CLIENT_KEYS.map((key) => env[key]?.trim()).flatMap((id) => (id ? ["service:" + id] : [])),
    );
    const subjects = new Set<string>();
    let rejected = 0;
    for (const entry of entries(raw)) {
        if (SERVICE_SUBJECT.test(entry) && !testOnly.has(entry)) subjects.add(entry);
        else rejected++;
    }
    return { subjects, rejected };
}

function isListedService(login: LoginIdentity, serviceSubjects: ReadonlySet<string>): boolean {
    const subject = login.authenticatedSubject;
    // A person always has a `user:` subject; a verified email means this is not a service token.
    return (
        subject !== undefined &&
        login.authenticatedEmail === undefined &&
        SERVICE_SUBJECT.test(subject) &&
        serviceSubjects.has(subject)
    );
}

export function withTrustedRoleTags(
    tags: readonly string[],
    login: LoginIdentity,
    source: EmployeeRoleSource,
): string[] {
    const result = tags.filter((tag) => tag !== EMPLOYEE_ROLE_TAG);
    const email = login.authenticatedEmail?.trim().toLowerCase();
    const role =
        email && source.emails.has(email)
            ? "employee"
            : isListedService(login, source.serviceSubjects)
              ? "service"
              : "none";
    if (role !== "none") result.push(EMPLOYEE_ROLE_TAG);
    // One line per connection so the outcome can be counted in production; it never names the person or service.
    // verified_email=no means the login carries no verified email (a service, or a token from before 2026-12-09).
    console.info(`employee_role_assigned role=${role} verified_email=${email ? "yes" : "no"}`);
    return result;
}

let cached: { key: string; source: EmployeeRoleSource } | undefined;

/** Never logs the lists, an address or a subject; only whether a source is configured and how many. */
export function employeeRoleFromEnv(env: NodeJS.ProcessEnv = process.env): EmployeeRoleSource {
    const key = JSON.stringify([
        env.RAYVEN_EMPLOYEE_EMAILS,
        env.RAYVEN_EMPLOYEE_SERVICE_SUBJECTS,
        ...TEST_ONLY_CLIENT_KEYS.map((name) => env[name]),
    ]);
    if (cached && cached.key === key) return cached.source;
    const emails = parseEmployeeEmails(env.RAYVEN_EMPLOYEE_EMAILS);
    const services = parseEmployeeServiceSubjects(env.RAYVEN_EMPLOYEE_SERVICE_SUBJECTS, env);
    if (emails.size === 0) console.info("employee_role_source_empty");
    console.info(`employee_role_service_subjects configured=${services.subjects.size} rejected=${services.rejected}`);
    const source = { emails, serviceSubjects: services.subjects };
    cached = { key, source };
    return source;
}
