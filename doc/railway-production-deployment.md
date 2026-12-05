# Railway production deployment

The repository's `Dockerfile` ends with the `cloud` stage. Railway does not
support selecting a Docker build target, so deploying the root Dockerfile
directly would build the wrong application variant.

`Dockerfile.railway` uses the published production image as its base. It keeps
Railway's Dockerfile builder and volume-backed deployment path while selecting
the self-hosted variant. Set `RAILWAY_DOCKERFILE_PATH=Dockerfile.railway` and
`PAPERCLIP_VERSION=2026.1202.0` on the service.

The production image listens on port `3100` and checks `/api/health`. Railway
must mount durable storage at `/paperclip` and use one service replica.

For an exact-source image, publish the maintained `production` target for the
required commit and replace the base image with its immutable digest. Do not
build the root Dockerfile without a target because its final stage is `cloud`.
