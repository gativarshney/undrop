#include "config.hpp"

#include <cstdlib>
#include <sstream>
#include <stdexcept>

namespace {

// Reads a whole number between `lowest` and `highest` from the environment.
long readNumber(const char *name, long fallback, long lowest, long highest) {
	const char *value = std::getenv(name);
	if (!value || !*value)
		return fallback;

	char *end = nullptr;
	const long number = std::strtol(value, &end, 10);
	if (*end != '\0' || number < lowest || number > highest)
		throw std::runtime_error(std::string(name) + " must be a number from " +
		                         std::to_string(lowest) + " to " + std::to_string(highest) +
		                         ", got \"" + value + "\"");
	return number;
}

uint16_t readPort(const char *name, uint16_t fallback) {
	return static_cast<uint16_t>(readNumber(name, fallback, 1, 65535));
}

} // namespace

Config loadConfig() {
	Config config;

	if (const char *nodeId = std::getenv("NODE_ID"); nodeId && *nodeId)
		config.nodeId = nodeId;

	config.controlPort = readPort("CONTROL_PORT", config.controlPort);
	config.mediaPort = readPort("MEDIA_PORT", config.mediaPort);
	config.controlGraceSeconds = static_cast<int>(
	    readNumber("CONTROL_GRACE_SECONDS", config.controlGraceSeconds, 1, 3600));

	config.heartbeatMs = static_cast<int>(readNumber("HEARTBEAT_MS", config.heartbeatMs, 10, 10000));
	config.allowCrash = readNumber("ALLOW_CRASH", 0, 0, 1) == 1;

	// An empty ADVERTISED_IPS is allowed and means "advertise nothing extra".
	if (const char *ips = std::getenv("ADVERTISED_IPS")) {
		config.advertisedIps.clear();
		std::stringstream list(ips);
		std::string ip;
		while (std::getline(list, ip, ',')) {
			if (!ip.empty())
				config.advertisedIps.push_back(ip);
		}
	}

	return config;
}
