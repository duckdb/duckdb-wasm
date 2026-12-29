#include "duckdb/web/arrow_ipc_exporter.h"

#include <cmath>
#include <cstring>
#include <utility>

#include "duckdb/common/types/hugeint.hpp"
#include "duckdb/common/vector_size.hpp"

namespace duckdb {
namespace web {

namespace {

/// The rules are those of ArrowIPCWriter
cxx::LogicalType CastedType(cxx::Factory& factory, const cxx::LogicalType& type, const QueryConfig& config) {
    switch (type.GetTypeId()) {
        case cxx::LogicalTypeId::BIGINT:
        case cxx::LogicalTypeId::UBIGINT:
            if (config.cast_bigint_to_double.value_or(false)) return factory.CreateType(cxx::LogicalTypeId::DOUBLE);
            break;
        case cxx::LogicalTypeId::DECIMAL:
            if (config.cast_decimal_to_double.value_or(false)) return factory.CreateType(cxx::LogicalTypeId::DOUBLE);
            break;
        case cxx::LogicalTypeId::TIMESTAMP:
        case cxx::LogicalTypeId::TIMESTAMP_SEC:
        case cxx::LogicalTypeId::TIMESTAMP_MS:
        case cxx::LogicalTypeId::TIMESTAMP_NS:
        case cxx::LogicalTypeId::TIMESTAMP_TZ:
            if (config.cast_timestamp_to_date.value_or(false)) {
                return factory.CreateType(cxx::LogicalTypeId::TIMESTAMP_MS);
            }
            break;
        default:
            break;
    }
    return type.Copy();
}

std::vector<cxx::LogicalType> CastedTypes(cxx::Factory& factory, const std::vector<cxx::LogicalType>& types,
                                          const QueryConfig& config) {
    std::vector<cxx::LogicalType> casted;
    casted.reserve(types.size());
    for (auto& type : types) casted.push_back(CastedType(factory, type, config));
    return casted;
}

/// cxx::ArrowExporter reports the time zone of the session. Clients get UTC, as from ArrowIPCWriter
void RewriteTimeZones(ArrowSchema& schema) {
    // The format strings belong to the schema holder and are not freed on their own
    for (auto utc : {"tss:UTC", "tsm:UTC", "tsu:UTC", "tsn:UTC"}) {
        if (std::strncmp(schema.format, utc, 4) == 0 && schema.format[4] != '\0') {
            schema.format = utc;
            break;
        }
    }
    for (int64_t i = 0; i < schema.n_children; i++) RewriteTimeZones(*schema.children[i]);
    if (schema.dictionary) RewriteTimeZones(*schema.dictionary);
}

template <typename T, typename F>
void ScaleDecimals(const cxx::VectorView& view, double factor, cxx::Vector& target, F to_double) {
    auto unscaled = view.Data<T>();
    auto out = target.GetDataMutable<double>();
    auto validity = target.GetValidityMutable();
    for (cxx::idx_t row = 0; row < view.count; row++) {
        auto idx = view.SelAt(row);
        if (!view.RowIsValid(idx)) {
            validity.SetInvalid(row);
            continue;
        }
        out[row] = to_double(unscaled[idx]) * factor;
    }
}

/// Scales like ArrowIPCWriter: the unscaled value as double times 10^-scale. The engine's cast is rounded
/// correctly and would change the results
void CastDecimalToDouble(const cxx::LogicalType& type, const cxx::Vector& source, cxx::Vector& target) {
    auto factor = std::pow(10.0, -static_cast<double>(type.GetDecimalScale()));
    auto width = type.GetDecimalWidth();
    auto view = source.GetView();
    target.SetSize(view.count);
    auto widen = [](auto value) { return static_cast<double>(value); };
    if (width <= 4) {
        ScaleDecimals<int16_t>(view, factor, target, widen);
    } else if (width <= 9) {
        ScaleDecimals<int32_t>(view, factor, target, widen);
    } else if (width <= 18) {
        ScaleDecimals<int64_t>(view, factor, target, widen);
    } else {
        ScaleDecimals<cxx::int128_t>(view, factor, target, [](const cxx::int128_t& value) {
            return Hugeint::Cast<double>(hugeint_t(value.upper, value.lower));
        });
    }
}

}  // namespace

ArrowIPCExporter::ArrowIPCExporter(cxx::Context& context, cxx::Factory& factory, std::vector<cxx::LogicalType> types,
                                   const std::vector<std::string>& names, const QueryConfig& config)
    : factory_(factory),
      types_(std::move(types)),
      casted_types_(CastedTypes(factory, types_, config)),
      // Joins short chunks, which a selective filter streams in large numbers
      exporter_(context, casted_types_, names, STANDARD_VECTOR_SIZE) {
    exporter_.GetSchema(*encoder_.schema());
    RewriteTimeZones(*encoder_.schema());
    for (size_t col = 0; col < types_.size(); col++) {
        if (types_[col] == casted_types_[col]) continue;
        needs_cast_ = true;
        if (casted_types_[col].GetTypeId() == cxx::LogicalTypeId::TIMESTAMP_MS) encoder_.PatchTimestampToDate64(col);
    }
}

cxx::DataChunk ArrowIPCExporter::CastChunk(const cxx::DataChunk& chunk) {
    auto casted = factory_.CreateDataChunk(casted_types_);
    for (size_t col = 0; col < types_.size(); col++) {
        auto source = chunk.GetVector(col);
        auto target = casted.GetVector(col);
        if (types_[col] == casted_types_[col]) {
            target.Reference(source);
        } else if (types_[col].GetTypeId() == cxx::LogicalTypeId::DECIMAL) {
            // GetView does not read every layout
            if (source.GetVectorType() == cxx::VectorType::OTHER) source.Flatten();
            CastDecimalToDouble(types_[col], source, target);
        } else {
            source.Cast(factory_, target);
        }
    }
    return casted;
}

web::Status ArrowIPCExporter::WriteChunk(const cxx::DataChunk& chunk) {
    if (!encoder_.started()) WEB_RETURN_NOT_OK(encoder_.Begin());
    if (needs_cast_) {
        exporter_.Append(CastChunk(chunk));
    } else {
        exporter_.Append(chunk);
    }
    return WriteReadyArrays();
}

web::Status ArrowIPCExporter::WriteReadyArrays() {
    while (true) {
        nanoarrow::UniqueArray array;
        if (!exporter_.NextArray(*array.get())) return web::Status::OK();
        WEB_RETURN_NOT_OK(encoder_.WriteArray(*array.get()));
    }
}

web::Result<std::shared_ptr<web::Buffer>> ArrowIPCExporter::Finish() {
    if (!encoder_.started()) WEB_RETURN_NOT_OK(encoder_.Begin());
    exporter_.Flush();
    WEB_RETURN_NOT_OK(WriteReadyArrays());
    WEB_RETURN_NOT_OK(encoder_.Finish());
    return encoder_.TakeBuffer();
}

}  // namespace web
}  // namespace duckdb
