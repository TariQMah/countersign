/** The only place in the platform that reads the wall clock. */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date(Date.now());
