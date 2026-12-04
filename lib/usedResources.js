'use strict';

/** Feature flag of js-controller 8+, which keeps the used resources (ports, serial ports, ...) per host */
const USED_RESOURCES_FEATURE = 'CONTROLLER_USED_RESOURCES';

/**
 * The part of the adapter API this needs. Older `@iobroker/types` do not know `registerUsedResource` yet.
 *
 * @typedef {object} ResourceAdapter
 * @property {(type: string, data: Record<string, string | number>) => Promise<void>} [registerUsedResource] registers a resource
 * @property {(feature: string) => boolean} [supportsFeature] checks a feature of js-controller
 */

/**
 * Report a resource this instance uses to js-controller, which lists it per host and warns when it is used twice.
 * Does nothing on a js-controller without the registry.
 *
 * @param {ioBroker.Adapter} adapter the adapter instance
 * @param {'tcpPort' | 'udpPort' | 'serialPort'} type the resource type
 * @param {Record<string, string | number>} data the resource, e.g. { port: 8080, bind: '0.0.0.0' } or { port: '/dev/ttyUSB0' }
 * @returns {Promise<boolean>} true if js-controller registered it
 */
async function registerUsedResource(adapter, type, data) {
    const resourceAdapter = /** @type {ResourceAdapter} */ (/** @type {unknown} */ (adapter));
    if (
        typeof resourceAdapter.registerUsedResource !== 'function' ||
        typeof resourceAdapter.supportsFeature !== 'function' ||
        !resourceAdapter.supportsFeature(USED_RESOURCES_FEATURE)
    ) {
        return false;
    }
    try {
        await resourceAdapter.registerUsedResource(type, data);
        return true;
    } catch (err) {
        adapter.log.warn(`Cannot report the used ${type} ${JSON.stringify(data)} to js-controller: ${err.message}`);
        return false;
    }
}

module.exports = { registerUsedResource };
