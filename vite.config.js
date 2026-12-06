export default {
  define: { global: 'globalThis' },
  resolve: { alias: { buffer: 'buffer/' } },
  optimizeDeps: { include: ['cdt2d', 'box-intersect'] },
  build: {
    target: 'esnext',
  },
  worker: {
    format: 'es',
  },
};
