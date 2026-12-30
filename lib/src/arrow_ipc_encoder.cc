#include "duckdb/web/arrow_ipc_encoder.h"

#include <cstring>
#include <string>

namespace duckdb {
namespace web {

namespace {

/// Raise a nanoarrow error as arrow status
web::Status NanoarrowStatus(ArrowErrorCode code, ArrowError& error, const char* what) {
    if (code == NANOARROW_OK) return web::Status::OK();
    return web::Status::ExecutionError(std::string{what} + ": " + ArrowErrorMessage(&error));
}

#define RETURN_NOT_OK_NANOARROW(EXPR, WHAT)                                \
    do {                                                                   \
        ArrowError nanoarrow_error__{};                                    \
        WEB_RETURN_NOT_OK(NanoarrowStatus(EXPR, nanoarrow_error__, WHAT)); \
    } while (0)

}  // namespace

void ArrowIPCEncoder::PatchTimestampToDate64(size_t column) {
    auto child = schema_->children[column];
    // DuckDB keeps the format string alive in the schema holder, it is not freed on its own
    if (std::strncmp(child->format, "tsm:", 4) == 0) {
        child->format = "tdm";
    }
}

web::Status ArrowIPCEncoder::Begin() {
    buffer_.reset();
    ArrowBufferInit(buffer_.get());
    nanoarrow::ipc::UniqueOutputStream output;
    RETURN_NOT_OK_NANOARROW(ArrowIpcOutputStreamInitBuffer(output.get(), buffer_.get()), "output stream");
    writer_.reset();
    RETURN_NOT_OK_NANOARROW(ArrowIpcWriterInit(writer_.get(), output.get()), "writer");
    started_ = false;
    ArrowError error{};
    WEB_RETURN_NOT_OK(
        NanoarrowStatus(ArrowIpcWriterWriteSchema(writer_.get(), schema_.get(), &error), error, "schema"));
    started_ = true;
    return web::Status::OK();
}

web::Status ArrowIPCEncoder::WriteArray(ArrowArray& array) {
    nanoarrow::UniqueArrayView view;
    ArrowError error{};
    WEB_RETURN_NOT_OK(
        NanoarrowStatus(ArrowArrayViewInitFromSchema(view.get(), schema_.get(), &error), error, "array view"));
    WEB_RETURN_NOT_OK(NanoarrowStatus(ArrowArrayViewSetArray(view.get(), &array, &error), error, "array view"));
    // Dictionaries precede the batch that uses them and are repeated for every batch, as each array carries
    // its own (nanoarrow does the same in ArrowIpcWriterWriteArrayStream)
    int64_t next_dictionary_id = 0;
    WEB_RETURN_NOT_OK(WriteDictionaries(*view.get(), next_dictionary_id));
    return NanoarrowStatus(ArrowIpcWriterWriteArrayView(writer_.get(), view.get(), &error), error, "record batch");
}

web::Status ArrowIPCEncoder::WriteDictionaries(const ArrowArrayView& view, int64_t& next_dictionary_id) {
    if (view.dictionary) {
        ArrowError error{};
        auto dictionary_id = next_dictionary_id++;
        WEB_RETURN_NOT_OK(NanoarrowStatus(
            ArrowIpcWriterWriteDictionaryBatch(writer_.get(), dictionary_id, 0, view.dictionary, &error), error,
            "dictionary batch"));
    }
    for (int64_t i = 0; i < view.n_children; i++) {
        WEB_RETURN_NOT_OK(WriteDictionaries(*view.children[i], next_dictionary_id));
    }
    if (view.dictionary) {
        WEB_RETURN_NOT_OK(WriteDictionaries(*view.dictionary, next_dictionary_id));
    }
    return web::Status::OK();
}

web::Status ArrowIPCEncoder::Finish() {
    ArrowError error{};
    return NanoarrowStatus(ArrowIpcWriterWriteArrayView(writer_.get(), nullptr, &error), error, "end of stream");
}

std::shared_ptr<web::Buffer> ArrowIPCEncoder::TakeBuffer() {
    auto out = web::Buffer::FromString(
        std::string{reinterpret_cast<const char*>(buffer_->data), static_cast<size_t>(buffer_->size_bytes)});
    buffer_->size_bytes = 0;
    return out;
}

}  // namespace web
}  // namespace duckdb
