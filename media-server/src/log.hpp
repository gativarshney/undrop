#pragma once

#include <string>

// Small logger. Every line starts with the time and this server's node ID,
// so that logs from several media servers can be told apart later.
void setLogNodeId(const std::string &nodeId);
void logInfo(const std::string &message);
void logError(const std::string &message);
