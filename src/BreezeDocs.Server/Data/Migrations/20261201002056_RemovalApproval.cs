using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace BreezeDocs.Server.Data.Migrations
{
    /// <inheritdoc />
    public partial class RemovalApproval : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<bool>(
                name: "RequiresRemovalApproval",
                table: "IngestionRuns",
                type: "boolean",
                nullable: false,
                defaultValue: false);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "RequiresRemovalApproval",
                table: "IngestionRuns");
        }
    }
}
