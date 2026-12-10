.DEFAULT_GOAL := app

# ---------------------------------------------------------------------------
# Config

ROOT_DIR:=.

UID=${shell id -u}
GID=${shell id -g}

LIB_SOURCE_DIR="${ROOT_DIR}/lib"
LIB_DEBUG_DIR="${ROOT_DIR}/build/Debug"
LIB_RELEASE_DIR="${ROOT_DIR}/build/Release"
LIB_RELWITHDEBINFO_DIR="${ROOT_DIR}/build/RelWithDebInfo"
LIB_XRAY_DIR="${ROOT_DIR}/build/Xray"
DUCKDB_WASM_DIR="${ROOT_DIR}/packages/duckdb/src/wasm"
TARGET=base
GEN?=ninja
PORT?=8081

DUCKDB_HASH=${shell cd submodules/duckdb && git reflog -n 1 | head -c 10}

CACHE_DIRS=${ROOT_DIR}/.ccache/ ${ROOT_DIR}/.emscripten_cache/
DOCKER_EXEC_ENVIRONMENT=docker compose run duckdb-wasm-ci
# Build natively when emcc is on the PATH, and in the CI image otherwise.
EXEC_ENVIRONMENT:=$(if $(shell command -v emcc),,$(DOCKER_EXEC_ENVIRONMENT))

CORES=$(shell grep -c ^processor /proc/cpuinfo 2>/dev/null || sysctl -n hw.ncpu)

GTEST_FILTER=*
JS_FILTER=

EXTENSION_CACHE_DIR="${ROOT_DIR}/.ccache/extension"
JSON_EXTENSION_CACHE_FILE="${EXTENSION_CACHE_DIR}/json"
# Local extension checkouts to build, by name: EXTENSIONS="httpfs aws quack" takes ${EXTENSIONS_ROOT}/duckdb-<name>.
# A DUCKDB_<NAME>_DIRECTORY variable names another path.
EXTENSIONS?=
EXTENSIONS_ROOT?=$(abspath ${ROOT_DIR}/..)
$(if $(filter-out httpfs aws quack,${EXTENSIONS}),$(error EXTENSIONS takes httpfs, aws and quack, not: $(filter-out httpfs aws quack,${EXTENSIONS})))
DUCKDB_HTTPFS_DIRECTORY?=$(if $(filter httpfs,${EXTENSIONS}),${EXTENSIONS_ROOT}/duckdb-httpfs)
DUCKDB_AWS_DIRECTORY?=$(if $(filter aws,${EXTENSIONS}),${EXTENSIONS_ROOT}/duckdb-aws)
DUCKDB_QUACK_DIRECTORY?=$(if $(filter quack,${EXTENSIONS}),${EXTENSIONS_ROOT}/duckdb-quack)
LOCAL_EXTENSIONS=$(if ${DUCKDB_HTTPFS_DIRECTORY},httpfs) $(if ${DUCKDB_AWS_DIRECTORY},aws) $(if ${DUCKDB_QUACK_DIRECTORY},quack)
VCPKG_TOOLCHAIN_PATH?=${HOME}/vcpkg/scripts/buildsystems/vcpkg.cmake

cpp_lib: lib_tests

# ---------------------------------------------------------------------------
# Formatting

# Format all source files
.PHONY: format
format:
	${ROOT_DIR}/scripts/format.sh

.PHONY: check_format
check_format:
	${ROOT_DIR}/scripts/format.sh check

# ---------------------------------------------------------------------------
# Building
.PHONY: set_environment
set_environment:
	command -v emcc &> /dev/null && echo '\033[1m=== Using native mode ===\033[0m' && echo 'Emscripten from' && which emcc || echo '\033[1m === Using docker environment === \033[0m'

build/data:
	${ROOT_DIR}/scripts/generate_uni.sh
	${ROOT_DIR}/scripts/generate_tpch_tbl.sh 0.01
	${ROOT_DIR}/scripts/generate_tpch_tbl.sh 0.1
	${ROOT_DIR}/scripts/generate_tpch_tbl.sh 0.25
	${ROOT_DIR}/scripts/generate_tpch_tbl.sh 0.5
	${ROOT_DIR}/scripts/generate_tpch_arrow.sh 0.01
	${ROOT_DIR}/scripts/generate_tpch_arrow.sh 0.1
	${ROOT_DIR}/scripts/generate_tpch_arrow.sh 0.25
	${ROOT_DIR}/scripts/generate_tpch_arrow.sh 0.5
	${ROOT_DIR}/scripts/generate_tpch_sqlite.sh 0.01
	${ROOT_DIR}/scripts/generate_tpch_sqlite.sh 0.1
	${ROOT_DIR}/scripts/generate_tpch_sqlite.sh 0.25
	${ROOT_DIR}/scripts/generate_tpch_sqlite.sh 0.5
	${ROOT_DIR}/scripts/generate_tpch_duckdb.sh 0.01
	${ROOT_DIR}/scripts/generate_tpch_duckdb.sh 0.1
	${ROOT_DIR}/scripts/generate_tpch_duckdb.sh 0.25
	${ROOT_DIR}/scripts/generate_tpch_duckdb.sh 0.5
	touch build/data

# Compile the core in debug mode
.PHONY: lib
lib: submodules
	mkdir -p ${LIB_DEBUG_DIR}
	cmake -S ${LIB_SOURCE_DIR} -B ${LIB_DEBUG_DIR} \
		-DCMAKE_BUILD_TYPE=Debug \
		-DCMAKE_EXPORT_COMPILE_COMMANDS=1
	make -C${LIB_DEBUG_DIR} -j${CORES}

# Compile the core in release mode with debug symbols
.PHONY: lib_relwithdebinfo
lib_relwithdebinfo: submodules
	mkdir -p ${LIB_RELWITHDEBINFO_DIR}
	cmake -S ${LIB_SOURCE_DIR} -B ${LIB_RELWITHDEBINFO_DIR} \
		-DCMAKE_BUILD_TYPE=RelWithDebInfo
	make -C${LIB_RELWITHDEBINFO_DIR} -j${CORES}

DUCKDB_SOURCES := $(wildcard ${ROOT_DIR}/submodules/duckdb/src/*)

# Compile the core in release mode with debug symbols
# XXX Compiling gtest with a recent clang fails at the moment, recheck xray on linux when fixed
.PHONY: lib_xray
lib_xray: submodules
	mkdir -p ${LIB_XRAY_DIR}
	cmake -S ${LIB_SOURCE_DIR} -B ${LIB_XRAY_DIR} \
		-DWITH_XRAY=1 \
		-DCMAKE_BUILD_TYPE=RelWithDebInfo
	make -C${LIB_XRAY_DIR} -j${CORES}

# Compile the core in release mode
.PHONY: lib_release
lib_release: submodules
	mkdir -p ${LIB_RELEASE_DIR}
	cmake -S ${LIB_SOURCE_DIR} -B ${LIB_RELEASE_DIR} \
		-DCMAKE_BUILD_TYPE=Release
	make -C${LIB_RELEASE_DIR} -j${CORES}

# Instrument execution traces with xray
.PHONY: xray_tester
xray_tester: lib_xray
	rm ${LIB_XRAY_DIR}/xray-log.tester.*
	cd ${LIB_XRAY_DIR} && XRAY_OPTIONS="patch_premain=true xray_mode=xray-basic" ${LIB_XRAY_DIR}/tester --source_dir ${LIB_SOURCE_DIR} --gtest_filter=${GTEST_FILTER}
	llvm-xray-12 convert -symbolize ${LIB_XRAY_DIR}/xray-log.tester.* -instr_map ${LIB_XRAY_DIR}/tester -output-format=trace_event | gzip -9 > ${LIB_XRAY_DIR}/xray-log.tester.gz

# Perf the library with linux perf
.PHONY: lib_perf
perf_tester: lib_relwithdebinfo
	perf record --call-graph dwarf ${LIB_RELWITHDEBINFO_DIR}/tester --source_dir ${LIB_SOURCE_DIR} --gtest_filter=${GTEST_FILTER}
	hotspot ./perf.data

# Test the core library
.PHONY: lib_tests
lib_tests: lib
	${LIB_DEBUG_DIR}/tester --source_dir ${LIB_SOURCE_DIR} --gtest_filter=${GTEST_FILTER}

# Debug the core library
.PHONY: lib_tests_lldb
lib_tests_lldb: lib
	lldb ${LIB_DEBUG_DIR}/tester -- --source_dir ${LIB_SOURCE_DIR} --gtest_filter=${GTEST_FILTER}

# Debug the core library
.PHONY: lib_tests_gdb
lib_tests_gdb: lib
	gdb --args ${LIB_DEBUG_DIR}/tester --source_dir ${LIB_SOURCE_DIR} --gtest_filter=${GTEST_FILTER}

# Test the core library
.PHONY: lib_tests_rel
lib_tests_rel: lib_relwithdebinfo
	${LIB_RELWITHDEBINFO_DIR}/tester --source_dir ${LIB_SOURCE_DIR} --gtest_filter=${GTEST_FILTER}

# Test the core library
.PHONY: lib_tests_rel_lldb
lib_tests_rel_lldb: lib_relwithdebinfo
	lldb ${LIB_RELWITHDEBINFO_DIR}/tester -- --source_dir ${LIB_SOURCE_DIR} --gtest_filter=${GTEST_FILTER}

# Debug the library
.PHONY: lib_debug
lib_debug: lib
	lldb --args ${LIB_DEBUG_DIR}/tester ${LIB_SOURCE_DIR}

bench_build: yarn_install
	yarn workspace @duckdb/benchmarks build
	touch build/bench_build


.PHONY: bench_tpch_aq
bench_tpch_aq: build/data bench_build yarn_install
	yarn workspace @duckdb/benchmarks bench:system:tpch:arquero 0.01
	yarn workspace @duckdb/benchmarks bench:system:tpch:arquero 0.1
	yarn workspace @duckdb/benchmarks bench:system:tpch:arquero 0.5

# Run all benchmarks for the paper
.PHONY: bench_tpch
bench_tpch_paper: build/data bench_build yarn_install
	yarn workspace @duckdb/benchmarks build
	yarn workspace @duckdb/benchmarks bench:system:tpch:lovefield 0.01
	yarn workspace @duckdb/benchmarks bench:system:tpch:lovefield 0.1
	yarn workspace @duckdb/benchmarks bench:system:tpch:lovefield 0.5
	yarn workspace @duckdb/benchmarks bench:system:tpch:arquero 0.01
	yarn workspace @duckdb/benchmarks bench:system:tpch:arquero 0.1
	yarn workspace @duckdb/benchmarks bench:system:tpch:arquero 0.5
	yarn workspace @duckdb/benchmarks bench:system:tpch:sqljs 0.01
	yarn workspace @duckdb/benchmarks bench:system:tpch:sqljs 0.1
	yarn workspace @duckdb/benchmarks bench:system:tpch:sqljs 0.5
	yarn workspace @duckdb/benchmarks bench:system:tpch:duckdb 0.01
	yarn workspace @duckdb/benchmarks bench:system:tpch:duckdb 0.1
	yarn workspace @duckdb/benchmarks bench:system:tpch:duckdb 0.5

.PHONY: bench_all
bench_all: bench_build bench_internal bench_system_sort_int bench_system_sum_csv bench_system_sort_int bench_system_regex bench_system_join_2 bench_system_join_3 build/data
	yarn workspace @duckdb/benchmarks bench:system:tpch:duckdb 0.1
	yarn workspace @duckdb/benchmarks bench:system:tpch:duckdb 0.25
	yarn workspace @duckdb/benchmarks bench:system:tpch:duckdb 0.5

.PHONY: bench_internal
bench_internal: bench_build
	yarn workspace @duckdb/benchmarks bench:internal

.PHONY: bench_system_sort_int
bench_system_sort_int: bench_build
	yarn workspace @duckdb/benchmarks bench:system:sort:int

.PHONY: bench_system_sum_csv
bench_system_sum_csv: bench_build
	yarn workspace @duckdb/benchmarks bench:system:sum:csv

.PHONY: bench_system_sum_int
bench_system_sum_int: bench_build
	yarn workspace @duckdb/benchmarks bench:system:sum:int

.PHONY: bench_system_regex
bench_system_regex: bench_build
	yarn workspace @duckdb/benchmarks bench:system:regex

.PHONY: bench_system_join_2
bench_system_join_2: bench_build
	yarn workspace @duckdb/benchmarks bench:system:join:2

.PHONY: bench_system_join_3
bench_system_join_3: bench_build
	yarn workspace @duckdb/benchmarks bench:system:join:3

.PHONY: bench_system_tpch
bench_system_tpch_duckdb: bench_build build/data
	yarn workspace @duckdb/benchmarks bench:system:tpch:duckdb 0.1


.PHONY: wasm_caches
wasm_caches: $(DUCKDB_SOURCES)
	mkdir -p ${ROOT_DIR}/.ccache ${ROOT_DIR}/.emscripten_cache
	chown -R $(id -u):$(id -g) ${ROOT_DIR}/.ccache ${ROOT_DIR}/.emscripten_cache
	rm -rf ${EXTENSION_CACHE_DIR}
	mkdir -p ${EXTENSION_CACHE_DIR}
	chown -R $(id -u):$(id -g) ${EXTENSION_CACHE_DIR}
	mkdir -p ${CACHE_DIRS}
ifeq (${DUCKDB_JSON}, 1)
	touch ${JSON_EXTENSION_CACHE_FILE}
endif

wrapped_wasm_caches:
	${EXEC_ENVIRONMENT} make wasm_caches
	mkdir -p build
	touch build/wrapped_wasm_caches

check_duckdb: $(DUCKDB_SOURCES)
	(cd ${ROOT_DIR}/build/dev/base && make clean) || true
	(cd ${ROOT_DIR}/build/dev/threads && make clean) || true
	(cd ${ROOT_DIR}/build/relsize/base && make clean) || true
	(cd ${ROOT_DIR}/build/relsize/threads && make clean) || true
	(cd ${ROOT_DIR}/build/relperf/base && make clean) || true
	(cd ${ROOT_DIR}/build/relperf/threads && make clean) || true
	(cd ${ROOT_DIR}/build/debug/base && make clean) || true
	(cd ${ROOT_DIR}/build/debug/threads && make clean) || true
	touch check_duckdb

wasm_setup: set_environment check_duckdb wrapped_wasm_caches
	touch wasm_setup

.PHONY: wasm_dev
wasm_dev: wasm_setup
	${EXEC_ENVIRONMENT} ${ROOT_DIR}/scripts/wasm_build_lib.sh dev base
	${EXEC_ENVIRONMENT} ${ROOT_DIR}/scripts/wasm_build_lib.sh dev threads

.PHONY: wasm_relperf
wasm_relperf: wasm_setup
	${EXEC_ENVIRONMENT} ${ROOT_DIR}/scripts/wasm_build_lib.sh relperf base
	${EXEC_ENVIRONMENT} ${ROOT_DIR}/scripts/wasm_build_lib.sh relperf threads

.PHONY: wasm_relsize
wasm_relsize: wasm_setup
	${EXEC_ENVIRONMENT} ${ROOT_DIR}/scripts/wasm_build_lib.sh relsize base
	${EXEC_ENVIRONMENT} ${ROOT_DIR}/scripts/wasm_build_lib.sh relsize threads

.PHONY: wasm_debug
wasm_debug: wasm_setup
	${EXEC_ENVIRONMENT} ${ROOT_DIR}/scripts/wasm_build_lib.sh debug base
	${EXEC_ENVIRONMENT} ${ROOT_DIR}/scripts/wasm_build_lib.sh debug threads

wasm: wasm_relperf

.PHONY: wasm_star
wasm_star: wasm_relsize wasm_relperf wasm_dev wasm_debug

# Build the duckdb library in debug mode
.PHONY: js_debug
js_debug: build/bootstrap yarn_install
	yarn workspace @duckdb/duckdb-wasm build:debug

# Build the duckdb library in release mode
.PHONY: js_release
js_release: yarn_install
	yarn workspace @duckdb/duckdb-wasm build:release

# Build the duckdb docs
.PHONY: docs
docs: yarn_install
	yarn workspace @duckdb/duckdb-wasm docs

# Run the duckdb javascript tests
.PHONY: js_tests
js_tests: js_debug build/data
ifeq (${DUCKDB_WASM_LOADABLE_EXTENSIONS}, 1)
	# FIXME: build also for node and restore those tests
	yarn workspace @duckdb/duckdb-wasm test:chrome || echo "--- Parquet tests expected to fail!"
else
	yarn workspace @duckdb/duckdb-wasm test
endif

.PHONY: js_tests_release
js_tests_release: js_release
ifeq (${DUCKDB_WASM_LOADABLE_EXTENSIONS}, 1)
	# FIXME: build also for node and restore those tests
	yarn workspace @duckdb/duckdb-wasm test:chrome || echo "--- Parquet tests expected to fail!"
else
	yarn workspace @duckdb/duckdb-wasm test
endif

.PHONY: js_tests_browser_threads
js_tests_browser_threads: js_release
	yarn workspace @duckdb/duckdb-wasm test:chrome:threads

.PHONY: js_tests_browser_threads_smoke
js_tests_browser_threads_smoke: js_release
	yarn workspace @duckdb/duckdb-wasm test:chrome:threads:smoke

.PHONY: wasm_tests_threads_close_inflight
wasm_tests_threads_close_inflight: js_release
	node --test ${ROOT_DIR}/scripts/test_threads_close_inflight.test.cjs
	node ${ROOT_DIR}/scripts/test_threads_close_inflight.cjs

.PHONY: wasm_tests_pthread_glue
wasm_tests_pthread_glue:
	node ${ROOT_DIR}/scripts/test_wasm_pthread_glue.cjs ${ROOT_DIR}/packages/duckdb-wasm/src/bindings/duckdb-threads.js

# Run the duckdb javascript tests in browser
.PHONY: js_tests_browser
js_tests_browser: js_debug build/data
	yarn workspace @duckdb/duckdb-wasm test:chrome

# Run the duckdb javascript tests in browser
.PHONY: js_tests_browser_debug
js_tests_browser_debug: js_debug build/data
	yarn workspace @duckdb/duckdb-wasm test:browser:debug

# Run the duckdb javascript tests on nodejs
.PHONY: js_tests_node
js_tests_node: js_debug build/data
	yarn workspace @duckdb/duckdb-wasm test:node --filter=${JS_FILTER}

.PHONY: js_tests_node_debug
js_tests_node_debug: js_debug build/data
	yarn workspace @duckdb/duckdb-wasm test:node:debug --filter=${JS_FILTER}

.PHONY: app_start
app_start: yarn_install
	yarn workspace @duckdb/duckdb-wasm-app start

.PHONY: app_start_corp
app_start_corp:
	yarn workspace @duckdb/duckdb-wasm-app start:corp

.PHONY: app
app: wasm build/bootstrap docs js_tests_release
	yarn workspace @duckdb/duckdb-wasm-app build:release

.PHONY: build_loadable build_loadable_threads
build_loadable:
	DUCKDB_HTTPFS_DIRECTORY="${DUCKDB_HTTPFS_DIRECTORY}" \
	DUCKDB_AWS_DIRECTORY="${DUCKDB_AWS_DIRECTORY}" \
	DUCKDB_QUACK_DIRECTORY="${DUCKDB_QUACK_DIRECTORY}" \
	VCPKG_TOOLCHAIN_PATH="${VCPKG_TOOLCHAIN_PATH}" CORES="${CORES}" GEN="${GEN}" \
	USE_GENERATED_EXPORTED_LIST=no DUCKDB_WASM_LOADABLE_EXTENSIONS=1 \
		./scripts/wasm_build_lib.sh relsize ${TARGET}

build_loadable_threads:
	$(MAKE) build_loadable TARGET=threads

build_loadable_unsigned: build_loadable
        # need to propagate the unsigned flag

# Everything shell/index.html loads from a build: both Wasm variants with the local extension checkouts, the JavaScript
# package, and that package bundled with apache-arrow, so that the page imports it without a bundler of its own
.PHONY: shell_build
shell_build: build_loadable_threads build_loadable js_debug
	mkdir -p build/shell
	npx esbuild packages/duckdb-wasm/dist/duckdb-browser.mjs --bundle --format=esm --outfile=build/shell/duckdb-browser.mjs

.PHONY: serve serve_threads
serve: shell_build
	python3 ${ROOT_DIR}/scripts/serve_shell.py --port "${PORT}" --open '/?local-extensions'

serve_threads: shell_build
	python3 ${ROOT_DIR}/scripts/serve_shell.py --port "${PORT}" --open '/?local-extensions&threads'

.PHONY: shell_check
shell_check: shell_build
	node ${ROOT_DIR}/scripts/check_shell.cjs ${LOCAL_EXTENSIONS}
	node ${ROOT_DIR}/scripts/check_shell.cjs --threads ${LOCAL_EXTENSIONS}

.PHONY: app_server
app_server:
	python3 -m http.server 9003 --bind 127.0.0.1 --directory ./packages/duckdb-wasm-app/build/release/

# C++ formatting
.PHONY: clang_format
clang_format:
	python3 ./scripts/run_clang_format.py \
	--exclude ./lib/build \
	--exclude ./lib/third_party \
	-r ./lib/

# JS formatting
.PHONY: eslint
eslint:
	yarn workspace @duckdb/duckdb-wasm run lint
	yarn workspace @duckdb/benchmarks run lint

# Install all yarn packages
.PHONY: yarn_install
yarn_install:
	yarn
	yarn install

.PHONY: examples
examples: yarn_install
	yarn workspace @duckdb/duckdb-wasm-examples-bare-node test
	yarn workspace @duckdb/duckdb-wasm-examples-bare-browser build
	yarn workspace @duckdb/duckdb-wasm-examples-esbuild-node build
	yarn workspace @duckdb/duckdb-wasm-examples-esbuild-node test
	yarn workspace @duckdb/duckdb-wasm-examples-esbuild-browser build

# ---------------------------------------------------------------------------
# Environment

# Generate the compile commands for the language server
.PHONY: compile_commands
compile_commands:
	mkdir -p ${LIB_DEBUG_DIR}
	cmake -S ${LIB_SOURCE_DIR} -B ${LIB_DEBUG_DIR} \
		-DCMAKE_BUILD_TYPE=Debug \
		-DCMAKE_EXPORT_COMPILE_COMMANDS=1
	ln -sf ${LIB_DEBUG_DIR}/compile_commands.json ${LIB_SOURCE_DIR}/compile_commands.json

# Clean the repository
.PHONY: clean
clean:
	rm -rf build
	rm -rf target
	rm -rf packages/duckdb-wasm-app/build
	rm -rf submodules/duckdb/build
	rm -rf packages/duckdb-wasm/dist

build/docker_ci_image:
	command -v emcc &> /dev/null || docker compose build
	touch build/docker_ci_image

patch_duckdb:
	(find patches/duckdb/* -type f -name '*.patch' -print0 | xargs -0 cat | patch -p1 --forward -d submodules/duckdb) || true
	(find patches/rapidjson/* -type f -name '*.patch' -print0 | xargs -0 cat | patch -p1 --forward -d submodules/rapidjson) || true
	(find patches/duckdb-nanoarrow/* -type f -name '*.patch' -print0 | xargs -0 cat | patch -p1 --forward -d submodules/duckdb-nanoarrow) || true

apply_patches: patch_duckdb

submodules:
	# not recursive: duckdb-nanoarrow has its own duckdb submodule, which is not needed
	git submodule update --init
	touch submodules

# Build infrastructure and packages required for development
build/bootstrap: submodules yarn_install
	mkdir -p build
	touch build/bootstrap

update_exported_list:
	cd build/relsize/${TARGET} && wasm2wat duckdb_wasm.wasm --enable-all -o duckdb-wasm.wat
	cd build/relsize/${TARGET} && grep export duckdb-wasm.wat | cut -d \" -f2 | sed '$d' | grep -v "^orig" | grep -v "^dynCall_" > export_list.txt
        ## filter list of c++ symbols
	cd build/relsize/${TARGET} && cat export_list.txt | grep "^_" | grep -v "_Unwind_DeleteException" | grep -v "_Unwind_RaiseException" | grep -v "__syscall_shutdown" | grep -v "0\\00\\0" | grep -v "^_ZZN5arrow" | grep -v "^_ZGVZN5arrow" | grep -v "^_ZN5arrow" | sort > cpp_list
	cd build/relsize/${TARGET} && sed 's/^/_/g' cpp_list > exported_list.txt
        ## filter list of c symbols
	cd build/relsize/${TARGET} && cat export_list.txt | grep -v "^_" | grep -v "getTempRet" | grep -v "^sched_yield" | grep -v "emscripten_wget" | grep -v "0\\00\\0" | sort > c_exported_list
	# prepend '_'
	cd build/relsize/${TARGET} && sed 's/^/_/g' c_exported_list >> exported_list.txt
	cd build/relsize/${TARGET} && echo '__ZNSt3__26chrono12system_clock9to_time_tERKNS0_10time_pointIS1_NS0_8durationIxNS_5ratioILx1ELx1000000EEEEEEE' >> exported_list.txt
