#include "log.hpp"

#include <chrono>
#include <ctime>
#include <iostream>
#include <mutex>

namespace {

std::mutex gMutex;
std::string gNodeId = "media";

void write(const char *level, const std::string &message) {
	const std::time_t now = std::chrono::system_clock::to_time_t(std::chrono::system_clock::now());
	std::tm utc{};
	gmtime_r(&now, &utc);
	char stamp[32];
	std::strftime(stamp, sizeof(stamp), "%Y-%m-%dT%H:%M:%SZ", &utc);

	// Callbacks arrive on several threads. The lock keeps lines whole.
	std::lock_guard<std::mutex> lock(gMutex);
	std::cout << stamp << " [" << gNodeId << "] " << level << " " << message << std::endl;
}

} // namespace

void setLogNodeId(const std::string &nodeId) {
	std::lock_guard<std::mutex> lock(gMutex);
	gNodeId = nodeId;
}

void logInfo(const std::string &message) { write("info ", message); }
void logError(const std::string &message) { write("error", message); }
