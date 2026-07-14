# Runs the validator, TxLINE mock, production relayer, and E2E Mocha suite in
# one network namespace. The contracts image supplies the pinned Anchor toolchain.
FROM kicktick-contracts:dev

ARG USER_NAME=pdpvs
ARG GROUP_ID=1000
USER root
RUN mkdir -p /runner && chown -R ${USER_NAME}:${GROUP_ID} /runner
USER ${USER_NAME}
WORKDIR /runner

COPY --chown=${USER_NAME}:${GROUP_ID} relayer/package.json relayer/package-lock.json ./relayer/
RUN cd relayer && npm ci && npm install --no-save tsx@4.23.1
COPY --chown=${USER_NAME}:${GROUP_ID} relayer ./relayer
COPY --chown=${USER_NAME}:${GROUP_ID} kicktick ./kicktick
COPY --chown=${USER_NAME}:${GROUP_ID} tests ./tests
RUN ln -s ./relayer/node_modules ./node_modules

ENV KICKTICK_ROOT=/runner
ENV KICKTICK_CONTRACTS_DIR=/runner/kicktick
WORKDIR /runner
CMD ["bash"]
