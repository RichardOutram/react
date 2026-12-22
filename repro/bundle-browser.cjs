'use strict';

const path = require('path');
const fs = require('fs');
const {rollup} = require('rollup');
const {nodeResolve} = require('@rollup/plugin-node-resolve');
const commonjs = require('@rollup/plugin-commonjs');
const replace = require('@rollup/plugin-replace');
const flowRemoveTypes = require('flow-remove-types');

const rootDir = path.resolve(__dirname, '..');
const packagesDir = path.join(rootDir, 'packages');
const outFile = process.argv[2];
if (!outFile) {
  console.error('Usage: node repro/bundle-browser.cjs <output-esm-path>');
  process.exit(1);
}

const entryPath = path.resolve(__dirname, '.bundle-entry.js');
fs.writeFileSync(
  entryPath,
  `
import * as React from 'react';
import * as JSXRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
export { React, JSXRuntime, ReactDOM, ReactDOMClient };
export default { React, JSXRuntime, ReactDOM, ReactDOMClient };
`,
);

// Exact fork mappings for browser ReactDOMClient (experimental dev build)
const exactForks = {
  'react-reconciler/src/ReactFiberConfig': path.join(
    packagesDir,
    'react-reconciler/src/forks/ReactFiberConfig.dom.js',
  ),
  'shared/ReactFeatureFlags': path.join(
    packagesDir,
    'shared/forks/ReactFeatureFlags.experimental.js',
  ),
  ReactFeatureFlagsDynamic: path.join(
    packagesDir,
    'shared/ReactFeatureFlags.js',
  ),
  'shared/ReactSharedInternals': path.join(
    packagesDir,
    'react/src/ReactSharedInternalsClient.js',
  ),
  'shared/ReactDOMSharedInternals': path.join(
    packagesDir,
    'react-dom/src/ReactDOMSharedInternals.js',
  ),
  'react-dom-bindings/src/client/ReactFiberConfigDOM': path.join(
    packagesDir,
    'react-dom-bindings/src/client/ReactFiberConfigDOM.js',
  ),
  scheduler: path.join(packagesDir, 'scheduler/src/forks/Scheduler.js'),
  'scheduler/tracing': path.join(packagesDir, 'scheduler/tracing.js'),
};

function resolvePackagePath(source, importer) {
  if (exactForks[source]) {
    return exactForks[source];
  }
  if (source === 'react') {
    return path.join(packagesDir, 'react/index.js');
  }
  if (source === 'react/jsx-runtime') {
    return path.join(packagesDir, 'react/jsx-runtime.js');
  }
  if (source === 'react-dom') {
    return path.join(packagesDir, 'react-dom/index.js');
  }
  if (source === 'react-dom/client') {
    return path.join(packagesDir, 'react-dom/client.js');
  }
  // Relative imports inside react-reconciler to ./ReactFiberConfig
  if (
    importer &&
    (source === './ReactFiberConfig' || source === './ReactFiberConfig.js') &&
    importer.includes(`${path.sep}react-reconciler${path.sep}`)
  ) {
    return exactForks['react-reconciler/src/ReactFiberConfig'];
  }
  // Workspace package imports like 'shared/...' or 'react-dom-bindings/...'
  if (!source.startsWith('.') && !path.isAbsolute(source)) {
    const candidate = path.join(packagesDir, source);
    if (fs.existsSync(candidate + '.js')) return candidate + '.js';
    if (fs.existsSync(path.join(candidate, 'index.js'))) {
      return path.join(candidate, 'index.js');
    }
  }
  return null;
}

(async () => {
  try {
    const bundle = await rollup({
      input: entryPath,
      plugins: [
        {
          name: 'react-workspace-forks',
          resolveId(source, importer) {
            return resolvePackagePath(source, importer);
          },
        },
        {
          name: 'flow-remove-types',
          transform(code, id) {
            if (!id.endsWith('.js')) return null;
            const out = flowRemoveTypes(code, {all: true, pretty: false});
            return {code: out.toString(), map: null};
          },
        },
        replace({
          preventAssignment: true,
          values: {
            __DEV__: 'true',
            __PROFILE__: 'true',
            __EXPERIMENTAL__: 'true',
            __VARIANT__: 'false',
            __UMD__: 'false',
            'process.env.NODE_ENV': "'development'",
          },
        }),
        nodeResolve({browser: true}),
        commonjs(),
      ],
      onwarn(warning, warn) {
        if (
          warning.code === 'CIRCULAR_DEPENDENCY' ||
          warning.code === 'EVAL' ||
          warning.code === 'THIS_IS_UNDEFINED'
        ) {
          return;
        }
        warn(warning);
      },
    });

    await bundle.write({
      file: path.resolve(outFile),
      format: 'es',
      inlineDynamicImports: true,
    });
    await bundle.close();
    const sizeKB = (fs.statSync(path.resolve(outFile)).size / 1024).toFixed(1);
    console.log(`Built ${outFile} (${sizeKB} KB)`);
  } finally {
    if (fs.existsSync(entryPath)) {
      fs.unlinkSync(entryPath);
    }
  }
})().catch(err => {
  console.error(err);
  process.exit(1);
});
