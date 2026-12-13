// Requests and cached results from an earlier sign-in must not reach the next person's view.
let generation = 0;
export const memoryIdentity = () => generation;
export const memoryIdentityChanged = () => { generation += 1; };
