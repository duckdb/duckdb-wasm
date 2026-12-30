#ifndef INCLUDE_DUCKDB_WEB_ARROW_IPC_EXPORTER_H_
#define INCLUDE_DUCKDB_WEB_ARROW_IPC_EXPORTER_H_

#include <memory>
#include <string>
#include <vector>

#include "duckdb/web/arrow_ipc_encoder.h"
#include "duckdb/web/config.h"
#include "duckdb/web/status.h"
#include "duckdb_cpp.hpp"

namespace duckdb {
namespace web {

/// Does for the chunks of a C API v2 result what ArrowIPCWriter does for the engine's own chunks
class ArrowIPCExporter {
   public:
    /// The factory must outlive the exporter
    ArrowIPCExporter(cxx::Context& context, cxx::Factory& factory, std::vector<cxx::LogicalType> types,
                     const std::vector<std::string>& names, const QueryConfig& config);

    /// Rows that do not fill a record batch are held back until the next chunk or Finish
    web::Status WriteChunk(const cxx::DataChunk& chunk);
    web::Result<std::shared_ptr<web::Buffer>> Finish();

   private:
    cxx::Factory& factory_;
    std::vector<cxx::LogicalType> types_;
    std::vector<cxx::LogicalType> casted_types_;
    bool needs_cast_ = false;
    cxx::ArrowExporter exporter_;
    ArrowIPCEncoder encoder_;

    cxx::DataChunk CastChunk(const cxx::DataChunk& chunk);
    web::Status WriteReadyArrays();
};

}  // namespace web
}  // namespace duckdb

#endif
