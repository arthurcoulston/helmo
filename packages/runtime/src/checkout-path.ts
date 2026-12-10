/** Portable paths set by the installation, relative to a selected checkout. */
export function checkoutPath(value: unknown): value is string {
  return typeof value === 'string' && value.split('/').every(part =>
    /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..' && part !== '.git');
}
