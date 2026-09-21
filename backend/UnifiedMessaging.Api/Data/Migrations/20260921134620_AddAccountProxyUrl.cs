using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace UnifiedMessaging.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class AddAccountProxyUrl : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "ProxyUrl",
                table: "Accounts",
                type: "text",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "ProxyUrl",
                table: "Accounts");
        }
    }
}
