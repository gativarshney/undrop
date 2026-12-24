#include "config.hpp"

#include <cstdlib>
#include <sstream>
#include <stdexcept>

namespace {

uint16_t readPort(const char *name, uint16_t fallback) {
	const char *value = std::getenv(name);
	if (!value || !*value)
		return fallback;

	char *end = nullptr;
	const long port = std::strtol(value, &end, 10);
	if (*end != '\0' || port < 1 || port > 65535)
		throw std::runtime_error(std::string(name) + " must be a port number, got \"" + value + "\"");

	return static_cast<uint16_t>(port);
}

} // namespace

Config loadConfig() {
	Config config;

	if (const char *nodeId = std::getenv("NODE_ID"); nodeId && *nodeId)
		config.nodeId = nodeId;

	config.controlPort = readPort("CONTROL_PORT", config.controlPort);
	config.mediaPort = readPort("MEDIA_PORT", config.mediaPort);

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
