#pragma once

#include <cstdint>
#include <string>
#include <vector>

// Everything that can differ between two media servers. All of it comes from
// environment variables, so the same image can run as several nodes later.
struct Config {
	std::string nodeId = "media-1";       // NODE_ID
	uint16_t controlPort = 9000;          // CONTROL_PORT, TCP, signaling connects here
	uint16_t mediaPort = 40000;           // MEDIA_PORT, the one UDP port for all calls
	std::vector<std::string> advertisedIps = {"127.0.0.1"}; // ADVERTISED_IPS, comma separated
};

// Reads the environment. Throws std::runtime_error if a value is not usable.
Config loadConfig();
