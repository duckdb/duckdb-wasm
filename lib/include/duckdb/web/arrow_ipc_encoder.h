#ifndef INCLUDE_DUCKDB_WEB_ARROW_IPC_ENCODER_H_
#define INCLUDE_DUCKDB_WEB_ARROW_IPC_ENCODER_H_

#include <cstdint>
#include <memory>

#include "duckdb/web/status.h"
#include "nanoarrow/nanoarrow.hpp"
#include "nanoarrow/nanoarrow_ipc.hpp"

namespace duckdb {
namespace web {

class ArrowIPCEncoder {
   public:
    /// To be filled in before Begin
    ArrowSchema* schema() { return schema_.get(); }
    /// Turn a column of timestamps in milliseconds into a date64, which has the same layout
    void PatchTimestampToDate64(size_t column);

    /// Start a stream with its schema message
    web::Status Begin();
    bool started() const { return started_; }
    web::Status WriteArray(ArrowArray& array);
    web::Status Finish();
    /// Take the bytes written so far
    std::shared_ptr<web::Buffer> TakeBuffer();

   private:
    nanoarrow::UniqueSchema schema_;
    /// The IPC writer, appending to buffer_
    nanoarrow::ipc::UniqueWriter writer_;
    nanoarrow::UniqueBuffer buffer_;
    bool started_ = false;

    /// Write the dictionary batches of an array view, assigning ids in the order of the schema
    web::Status WriteDictionaries(const ArrowArrayView& view, int64_t& next_dictionary_id);
};

}  // namespace web
}  // namespace duckdb

#endif
