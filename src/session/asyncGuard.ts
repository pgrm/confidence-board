/**
 * Tracks lifecycle disposal and monotonic async attempt generations.
 * Ensures late-resolving or late-rejecting async calls never mutate newer state.
 */
export class AsyncAttemptGuard {
  private disposed = false;
  private generation = 0;

  begin(): number {
    return ++this.generation;
  }

  isCurrent(gen: number): boolean {
    return !this.disposed && this.generation === gen;
  }

  invalidate(): void {
    this.generation += 1;
  }

  activate(): void {
    this.disposed = false;
  }

  deactivate(): void {
    this.disposed = true;
    this.generation += 1;
  }

  isDisposed(): boolean {
    return this.disposed;
  }
}
