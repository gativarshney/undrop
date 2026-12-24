cmake_minimum_required(VERSION 3.20)
project(undrop-media-server LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

find_package(Threads REQUIRED)
find_package(LibDataChannel REQUIRED)
find_package(nlohmann_json REQUIRED)

add_executable(media-server
	src/main.cpp
	src/config.cpp
	src/control_link.cpp
	src/log.cpp
	src/media_server.cpp
	src/room.cpp)
target_compile_options(media-server PRIVATE -Wall -Wextra)
target_link_libraries(media-server PRIVATE
	LibDataChannel::LibDataChannel
	nlohmann_json::nlohmann_json
	Threads::Threads)

enable_testing()
add_executable(rtp_rewriter_test tests/rtp_rewriter_test.cpp)
target_compile_options(rtp_rewriter_test PRIVATE -Wall -Wextra)
target_link_libraries(rtp_rewriter_test PRIVATE LibDataChannel::LibDataChannel)
add_test(NAME rtp_rewriter_test COMMAND rtp_rewriter_test)
