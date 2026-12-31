/**
 * The answer to a read of what is being checked out. Null is a 404: it isn't
 * there. Any other refusal throws, so a busy or failing server is a failed
 * load to try again, never an item that doesn't exist.
 */
export async function readCheckoutItem<T>(res: Response): Promise<T | null> {
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`checkout item ${res.status}`);
  return (await res.json()) as T;
}
