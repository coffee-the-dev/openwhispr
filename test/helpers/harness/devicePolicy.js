// Fills in the state the IPCHandlers constructor sets up, for tests that build a
// handler from its prototype.
function withDevicePolicy(context) {
  if (!Object.hasOwn(context, "_uploadCancelRegistry"))
    context._uploadCancelRegistry =
      require("../../../src/helpers/uploadCancelRegistry").createUploadCancelRegistry();
  return context;
}

module.exports = { withDevicePolicy };
