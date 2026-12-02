// Random pauses between calls to the vendor, so a run does not look like a burst.

export function randomBetween(random, min, max) {
  return Math.round(min + random() * (max - min));
}

// ctx.sleep and ctx.random are injected so tests can use a fake clock.
export function pause(ctx, [min, max]) {
  return ctx.sleep(randomBetween(ctx.random, min, max));
}
