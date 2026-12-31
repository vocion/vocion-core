/**
 * Renders a first-boot script written for Terraform's templatefile().
 *
 * The CDK option boots the same box as infra/terraform, from the same file
 * (infra/terraform/user-data.sh), so the file is never forked. That file uses
 * templatefile() syntax: `${name}` is a variable, `$${` is a literal `${`.
 * This reproduces exactly that, for the four variables Terraform passes, and
 * refuses anything else rather than shipping a half-rendered script to a box.
 */
import fs from 'node:fs';

export type UserDataVars = {
  secret_id: string;
  region: string;
  git_repo: string;
  git_ref: string;
};

export function renderUserData(template: string, vars: UserDataVars): string {
  if (/(?:^|[^%])%\{/.test(template)) {
    throw new Error('user-data uses a templatefile() %{ } directive, which this renderer does not support');
  }
  const table: Record<string, string> = vars;
  const out = template.replace(/\$\$\{|\$\{([^}]*)\}/g, (match, name: string | undefined) => {
    if (match === '$${') {
      return '${';
    }
    if (name === undefined || !Object.hasOwn(table, name)) {
      throw new Error(`user-data references \${${name}}, which is not one of ${Object.keys(table).join(', ')}. Escape it as $\${${name}} if it is a shell variable.`);
    }
    return table[name]!;
  });
  return out;
}

export function renderUserDataFile(filePath: string, vars: UserDataVars): string {
  return renderUserData(fs.readFileSync(filePath, 'utf8'), vars);
}
