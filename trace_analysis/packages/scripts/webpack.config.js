// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0 that can be found in the
// LICENSE file in the root directory of this source tree.

const path = require('path');

module.exports = {
  mode: 'production',
  entry: {
    trace_query: './packages/trace_query/dist/cli/index.js',
  },
  output: {
    path: path.resolve(__dirname, 'dist', 'bundles'),
    filename: '[name].bundle.cjs',
    libraryTarget: 'commonjs2',
    globalObject: 'this',
  },
  target: 'node',
  externals: [
    (context, request, callback) => {
      if (request === './hook.cjs' || request === './hook') {
        return callback(null, `commonjs ${request}`);
      }
      callback();
    },
  ],
  resolve: {
    extensions: ['.js'],
    // Only the allowlist uses YAML. Ship the publisher's compact parser in the offline CLI.
    alias: {
      'js-yaml$': path.join(path.dirname(require.resolve('js-yaml/package.json', {
        paths: [path.resolve(__dirname, '../trace_query')],
      })), 'dist/js-yaml.min.js'),
    },
  },
  optimization: {
    minimize: false,
    concatenateModules: false,
    splitChunks: {
      chunks: 'all',
      name: 'shared',
    },
  },
  devtool: 'source-map',
};
