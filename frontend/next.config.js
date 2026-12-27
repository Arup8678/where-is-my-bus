const path = require('path');
/** @type {import('next').NextConfig} */
const nextConfig = {
  webpack: (config, { isServer }) => {
    config.resolve.alias['@'] = path.resolve(__dirname, 'src');
    // Files under ../backend resolve @prisma/client from the repository root; point them at the generated client here
    config.resolve.alias['.prisma/client'] = path.resolve(__dirname, 'node_modules/.prisma/client');
    return config;
  }
};
module.exports = nextConfig;
