const fsShim = {
  readFileSync(): never {
    throw new Error('node:fs is not available in the browser bundle');
  },
};

export default fsShim;
